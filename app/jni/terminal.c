#include "terminal.h"
#include "paths.h"

#include <stdio.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <signal.h>
#include <sys/wait.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <pty.h>
#include <android/log.h>

/* Escape sequence logger — writes all sequences to file for analysis */
static FILE* esc_log = NULL;

static void esc_log_open(void) {
    if (!esc_log) {
        esc_log = fopen(VIBE_ROOT "/esc_log.txt", "w");
        if (esc_log) setbuf(esc_log, NULL); /* unbuffered */
    }
}

static void esc_log_write(const char* fmt, ...) {
    if (!esc_log) return;
    va_list ap;
    va_start(ap, fmt);
    vfprintf(esc_log, fmt, ap);
    va_end(ap);
}

#define TAG "VibeTerm"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

/* ---- helpers ---- */

static void clear_row(Terminal* term, TermCell* row) {
    for (int c = 0; c < term->cols; c++) {
        row[c].ch = ' ';
        row[c].attr = 0;
        row[c].dirty = 1;
    }
}

static void clear_screen(Terminal* term) {
    for (int r = 0; r < term->rows; r++) {
        clear_row(term, term->cells[r]);
    }
    term->full_dirty = 1;
}

static void scroll_region_up(Terminal* term, int top, int bottom, int count) {
    /* Push lines into scrollback if scrolling the whole screen from top */
    if (top == term->scroll_top && top == 0 && !term->using_alt_screen) {
        int to_save = count < (bottom - top + 1) ? count : (bottom - top + 1);
        for (int i = 0; i < to_save; i++) {
            int sb_idx = term->scrollback_count % TERM_SCROLLBACK;
            memcpy(term->scrollback[sb_idx], term->cells[top + i], sizeof(TermCell) * term->cols);
            term->scrollback_count++;
        }
    }

    for (int i = 0; i < count; i++) {
        if (top + count <= bottom) {
            for (int r = top; r <= bottom - count; r++) {
                memcpy(term->cells[r], term->cells[r + count], sizeof(TermCell) * term->cols);
                for (int c = 0; c < term->cols; c++) term->cells[r][c].dirty = 1;
            }
        }
        /* Clear the bottom lines */
    }
    for (int r = bottom - count + 1; r <= bottom; r++) {
        if (r >= 0 && r < term->rows) clear_row(term, term->cells[r]);
    }
    term->full_dirty = 1;
}

static void scroll_region_down(Terminal* term, int top, int bottom, int count) {
    for (int r = bottom; r >= top + count; r--) {
        memcpy(term->cells[r], term->cells[r - count], sizeof(TermCell) * term->cols);
        for (int c = 0; c < term->cols; c++) term->cells[r][c].dirty = 1;
    }
    for (int r = top; r < top + count && r <= bottom; r++) {
        clear_row(term, term->cells[r]);
    }
    term->full_dirty = 1;
}

static void put_char(Terminal* term, uint32_t ch) {
    if (term->cursor_col >= term->cols) {
        if (term->auto_wrap) {
            term->cursor_col = 0;
            term->cursor_row++;
            if (term->cursor_row > term->scroll_bottom) {
                term->cursor_row = term->scroll_bottom;
                scroll_region_up(term, term->scroll_top, term->scroll_bottom, 1);
            }
        } else {
            term->cursor_col = term->cols - 1;
        }
    }

    int r = term->cursor_row;
    int c = term->cursor_col;
    if (r >= 0 && r < term->rows && c >= 0 && c < term->cols) {
        term->cells[r][c].ch = ch;
        term->cells[r][c].attr = term->current_attr;
        term->cells[r][c].dirty = 1;
    }
    term->cursor_col++;
}

/* ---- CSI sequence handling ---- */

static void parse_csi_params(const char* buf, int len, int* params, int* nparam) {
    *nparam = 0;
    int val = 0;
    int has_val = 0;
    for (int i = 0; i < len; i++) {
        if (buf[i] >= '0' && buf[i] <= '9') {
            val = val * 10 + (buf[i] - '0');
            has_val = 1;
        } else if (buf[i] == ';') {
            params[(*nparam)++] = has_val ? val : 0;
            val = 0;
            has_val = 0;
            if (*nparam >= 16) break;
        }
    }
    if (has_val || *nparam > 0) {
        params[(*nparam)++] = val;
    }
}

static void handle_csi(Terminal* term, char final_ch) {
    int params[16] = {0};
    int nparam = 0;

    /* Check for '?' prefix (DEC private mode) */
    int dec_private = 0;
    char* buf = term->csi_buf;
    int len = term->csi_len;
    if (len > 0 && buf[0] == '?') {
        dec_private = 1;
        buf++;
        len--;
    }

    parse_csi_params(buf, len, params, &nparam);

    int n = (nparam > 0 && params[0] > 0) ? params[0] : 1;
    int m = (nparam > 1 && params[1] > 0) ? params[1] : 1;

    if (dec_private) {
        /* DEC private modes */
        switch (final_ch) {
            case 'h': /* DECSET */
                for (int i = 0; i < nparam; i++) {
                    switch (params[i]) {
                        case 1: /* DECCKM — cursor key mode: arrows send ESC O x vs ESC [ x */
                            LOGI("DECSET 1: DECCKM (cursor key mode) — not implemented");
                            break;
                        case 7: term->auto_wrap = 1; break;
                        case 25: term->cursor_visible = 1; break;
                        case 1049: /* Alt screen + save cursor */
                        case 47:
                        case 1047:
                            if (!term->using_alt_screen) {
                                term->alt_cursor_row = term->cursor_row;
                                term->alt_cursor_col = term->cursor_col;
                                memcpy(term->alt_cells, term->cells, sizeof(term->cells));
                                clear_screen(term);
                                term->using_alt_screen = 1;
                            }
                            break;
                        /* Not implemented:
                         *   2: DECANM (ANSI/VT52 mode)
                         *  12: cursor blink
                         *  1000-1006: mouse tracking modes
                         *  2004: bracketed paste mode
                         */
                        default:
                            LOGI("DECSET %d: not implemented", params[i]);
                            break;
                    }
                }
                break;
            case 'l': /* DECRST */
                for (int i = 0; i < nparam; i++) {
                    switch (params[i]) {
                        case 7: term->auto_wrap = 0; break;
                        case 25: term->cursor_visible = 0; break;
                        case 1049:
                        case 47:
                        case 1047:
                            if (term->using_alt_screen) {
                                memcpy(term->cells, term->alt_cells, sizeof(term->cells));
                                term->cursor_row = term->alt_cursor_row;
                                term->cursor_col = term->alt_cursor_col;
                                term->using_alt_screen = 0;
                                term->full_dirty = 1;
                            }
                            break;
                        default:
                            LOGI("DECRST %d: not implemented", params[i]);
                            break;
                    }
                }
                break;
        }
        return;
    }

    LOGI("CSI: %.*s%c (dec=%d)", term->csi_len, term->csi_buf, final_ch, dec_private);
    esc_log_write("CSI %.*s%c\n", term->csi_len, term->csi_buf, final_ch);

    switch (final_ch) {
        case 'A': /* CUU — cursor up */
            term->cursor_row -= n;
            if (term->cursor_row < term->scroll_top) term->cursor_row = term->scroll_top;
            break;
        case 'B': /* CUD — cursor down */
            term->cursor_row += n;
            if (term->cursor_row > term->scroll_bottom) term->cursor_row = term->scroll_bottom;
            break;
        case 'C': /* CUF — cursor forward */
            term->cursor_col += n;
            if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
            break;
        case 'D': /* CUB — cursor backward */
            term->cursor_col -= n;
            if (term->cursor_col < 0) term->cursor_col = 0;
            break;
        case 'E': /* CNL — cursor next line */
            term->cursor_row += n;
            if (term->cursor_row > term->scroll_bottom) term->cursor_row = term->scroll_bottom;
            term->cursor_col = 0;
            break;
        case 'F': /* CPL — cursor previous line */
            term->cursor_row -= n;
            if (term->cursor_row < term->scroll_top) term->cursor_row = term->scroll_top;
            term->cursor_col = 0;
            break;
        case 'G': /* CHA — cursor horizontal absolute */
            term->cursor_col = n - 1;
            if (term->cursor_col < 0) term->cursor_col = 0;
            if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
            break;
        case 'H': /* CUP — cursor position */
        case 'f':
            term->cursor_row = (nparam > 0 ? params[0] : 1) - 1;
            term->cursor_col = (nparam > 1 ? params[1] : 1) - 1;
            if (term->cursor_row < 0) term->cursor_row = 0;
            if (term->cursor_row >= term->rows) term->cursor_row = term->rows - 1;
            if (term->cursor_col < 0) term->cursor_col = 0;
            if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
            break;
        case 'J': /* ED — erase in display */
            switch (nparam > 0 ? params[0] : 0) {
                case 0: /* cursor to end */
                    for (int c = term->cursor_col; c < term->cols; c++) {
                        term->cells[term->cursor_row][c].ch = ' ';
                        term->cells[term->cursor_row][c].dirty = 1;
                    }
                    for (int r = term->cursor_row + 1; r < term->rows; r++) clear_row(term, term->cells[r]);
                    break;
                case 1: /* start to cursor */
                    for (int r = 0; r < term->cursor_row; r++) clear_row(term, term->cells[r]);
                    for (int c = 0; c <= term->cursor_col && c < term->cols; c++) {
                        term->cells[term->cursor_row][c].ch = ' ';
                        term->cells[term->cursor_row][c].dirty = 1;
                    }
                    break;
                case 2: /* whole screen */
                case 3:
                    clear_screen(term);
                    break;
            }
            term->full_dirty = 1;
            break;
        case 'K': /* EL — erase in line */
            switch (nparam > 0 ? params[0] : 0) {
                case 0: /* cursor to end of line */
                    for (int c = term->cursor_col; c < term->cols; c++) {
                        term->cells[term->cursor_row][c].ch = ' ';
                        term->cells[term->cursor_row][c].dirty = 1;
                    }
                    break;
                case 1: /* start to cursor */
                    for (int c = 0; c <= term->cursor_col && c < term->cols; c++) {
                        term->cells[term->cursor_row][c].ch = ' ';
                        term->cells[term->cursor_row][c].dirty = 1;
                    }
                    break;
                case 2: /* whole line */
                    clear_row(term, term->cells[term->cursor_row]);
                    break;
            }
            break;
        case 'L': /* IL — insert lines */
            scroll_region_down(term, term->cursor_row, term->scroll_bottom, n);
            break;
        case 'M': /* DL — delete lines */
            scroll_region_up(term, term->cursor_row, term->scroll_bottom, n);
            break;
        case 'P': /* DCH — delete characters */
            for (int c = term->cursor_col; c < term->cols - n; c++) {
                term->cells[term->cursor_row][c] = term->cells[term->cursor_row][c + n];
                term->cells[term->cursor_row][c].dirty = 1;
            }
            for (int c = term->cols - n; c < term->cols; c++) {
                term->cells[term->cursor_row][c].ch = ' ';
                term->cells[term->cursor_row][c].attr = 0;
                term->cells[term->cursor_row][c].dirty = 1;
            }
            break;
        case '@': /* ICH — insert characters */
            for (int c = term->cols - 1; c >= term->cursor_col + n; c--) {
                term->cells[term->cursor_row][c] = term->cells[term->cursor_row][c - n];
                term->cells[term->cursor_row][c].dirty = 1;
            }
            for (int c = term->cursor_col; c < term->cursor_col + n && c < term->cols; c++) {
                term->cells[term->cursor_row][c].ch = ' ';
                term->cells[term->cursor_row][c].attr = 0;
                term->cells[term->cursor_row][c].dirty = 1;
            }
            break;
        case 'S': /* SU — scroll up */
            scroll_region_up(term, term->scroll_top, term->scroll_bottom, n);
            break;
        case 'T': /* SD — scroll down */
            scroll_region_down(term, term->scroll_top, term->scroll_bottom, n);
            break;
        case 'X': /* ECH — erase characters */
            for (int c = term->cursor_col; c < term->cursor_col + n && c < term->cols; c++) {
                term->cells[term->cursor_row][c].ch = ' ';
                term->cells[term->cursor_row][c].attr = 0;
                term->cells[term->cursor_row][c].dirty = 1;
            }
            break;
        case 'd': /* VPA — vertical position absolute */
            term->cursor_row = n - 1;
            if (term->cursor_row < 0) term->cursor_row = 0;
            if (term->cursor_row >= term->rows) term->cursor_row = term->rows - 1;
            break;
        case 'm': /* SGR — select graphic rendition */
            if (nparam == 0) {
                term->current_attr = 0;
            }
            for (int i = 0; i < nparam; i++) {
                switch (params[i]) {
                    case 0: term->current_attr = 0; break;
                    case 1: term->current_attr |= ATTR_BOLD; break;
                    case 2: term->current_attr |= ATTR_DIM; break;
                    case 7: term->current_attr |= ATTR_INVERSE; break;
                    case 21: /* double underline off */
                    case 22: term->current_attr &= ~(ATTR_BOLD | ATTR_DIM); break;
                    case 27: term->current_attr &= ~ATTR_INVERSE; break;
                    case 38: /* foreground color — skip sub-params */
                        if (i + 1 < nparam && params[i+1] == 2) i += 4; /* 38;2;r;g;b */
                        else if (i + 1 < nparam && params[i+1] == 5) i += 2; /* 38;5;n */
                        break;
                    case 48: /* background color — skip sub-params */
                        if (i + 1 < nparam && params[i+1] == 2) i += 4;
                        else if (i + 1 < nparam && params[i+1] == 5) i += 2;
                        break;
                    /* 30-37, 39, 40-47, 49: basic colors — ignore for e-ink */
                }
            }
            break;
        case 'n': /* DSR — device status report */
            if (n == 6) {
                char buf[32];
                int len = snprintf(buf, sizeof(buf), "\x1b[%d;%dR", term->cursor_row + 1, term->cursor_col + 1);
                if (term->master_fd >= 0) write(term->master_fd, buf, len);
            }
            break;
        case 'r': /* DECSTBM — set scroll region */
            term->scroll_top = (nparam > 0 && params[0] > 0) ? params[0] - 1 : 0;
            term->scroll_bottom = (nparam > 1 && params[1] > 0) ? params[1] - 1 : term->rows - 1;
            if (term->scroll_top < 0) term->scroll_top = 0;
            if (term->scroll_bottom >= term->rows) term->scroll_bottom = term->rows - 1;
            if (term->scroll_top > term->scroll_bottom) term->scroll_top = 0;
            term->cursor_row = term->scroll_top;
            term->cursor_col = 0;
            break;
        case 's': /* SCP — save cursor position */
            LOGI("CSI s: save cursor (%d,%d)", term->cursor_row, term->cursor_col);
            term->saved_row = term->cursor_row;
            term->saved_col = term->cursor_col;
            break;
        case 'u': /* RCP — restore cursor position */
            LOGI("CSI u: restore cursor (%d,%d) -> (%d,%d)", term->cursor_row, term->cursor_col, term->saved_row, term->saved_col);
            term->cursor_row = term->saved_row;
            term->cursor_col = term->saved_col;
            if (term->cursor_row >= term->rows) term->cursor_row = term->rows - 1;
            if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
            break;
        case 't': /* Window manipulation — ignore (XTWINOPS: resize, iconify, etc.) */
            break;
        case 'c': /* DA — device attributes */
            if (term->master_fd >= 0) {
                const char* resp = "\x1b[?1;2c"; /* VT100 with AVO */
                write(term->master_fd, resp, strlen(resp));
            }
            break;
        default:
            LOGI("CSI unhandled final: '%c' (0x%02x) buf=%.*s", final_ch, final_ch, term->csi_len, term->csi_buf);
            break;
    }
    /* Log cursor position after cursor-moving commands */
    if (final_ch == 'A' || final_ch == 'B' || final_ch == 'C' || final_ch == 'D' ||
        final_ch == 'E' || final_ch == 'F' || final_ch == 'G' || final_ch == 'H' ||
        final_ch == 'f' || final_ch == 'd') {
        LOGI("CSI %.*s%c -> cursor=(%d,%d)", term->csi_len, term->csi_buf, final_ch, term->cursor_row, term->cursor_col);
    }
}

/* ---- byte parser ---- */

static void parse_byte(Terminal* term, unsigned char ch) {
    switch (term->parse_state) {
        case PS_NORMAL:
            if (ch == '\x1b') {
                term->parse_state = PS_ESC;
            } else if (ch == '\r') {
                term->cursor_col = 0;
            } else if (ch == '\n' || ch == '\x0b' || ch == '\x0c') {
                term->cursor_row++;
                if (term->cursor_row > term->scroll_bottom) {
                    term->cursor_row = term->scroll_bottom;
                    scroll_region_up(term, term->scroll_top, term->scroll_bottom, 1);
                }
            } else if (ch == '\b') {
                if (term->cursor_col > 0) term->cursor_col--;
            } else if (ch == '\t') {
                /* Tab to next 8-column stop */
                term->cursor_col = (term->cursor_col + 8) & ~7;
                if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
            } else if (ch == '\a') {
                /* Bell — ignore */
            } else if (ch == '\x0e' || ch == '\x0f') {
                /* Shift in/out — ignore */
            } else if (ch >= 32 && ch < 127) {
                put_char(term, (char)ch);
            } else if (ch >= 0xC0 && ch <= 0xF7) {
                /* UTF-8 leading byte — start multi-byte sequence */
                if (ch >= 0xF0) term->utf8_remain = 3;
                else if (ch >= 0xE0) term->utf8_remain = 2;
                else term->utf8_remain = 1;
                term->utf8_codepoint = ch & (0x3F >> term->utf8_remain);
            } else if (ch >= 0x80 && ch <= 0xBF && term->utf8_remain > 0) {
                /* UTF-8 continuation byte */
                term->utf8_codepoint = (term->utf8_codepoint << 6) | (ch & 0x3F);
                term->utf8_remain--;
                if (term->utf8_remain == 0) {
                    put_char(term, term->utf8_codepoint);
                }
            } else if (ch >= 0x80) {
                /* Stray non-ASCII byte, ignore */
                term->utf8_remain = 0;
            }
            break;

        case PS_ESC:
            esc_log_write("ESC 0x%02x '%c'\n", ch, (ch >= 32 && ch < 127) ? ch : '?');
            if (ch == '[') {
                term->parse_state = PS_CSI;
                term->csi_len = 0;
            } else if (ch == ']') {
                term->parse_state = PS_OSC;
                term->csi_len = 0;
            } else if (ch == '7') {
                /* Save cursor */
                term->saved_row = term->cursor_row;
                term->saved_col = term->cursor_col;
                term->parse_state = PS_NORMAL;
            } else if (ch == '8') {
                /* Restore cursor */
                term->cursor_row = term->saved_row;
                term->cursor_col = term->saved_col;
                term->parse_state = PS_NORMAL;
            } else if (ch == 'M') {
                /* Reverse index — cursor up, scroll if at top */
                if (term->cursor_row <= term->scroll_top) {
                    scroll_region_down(term, term->scroll_top, term->scroll_bottom, 1);
                } else {
                    term->cursor_row--;
                }
                term->parse_state = PS_NORMAL;
            } else if (ch == 'D') {
                /* Index — cursor down, scroll if at bottom */
                if (term->cursor_row >= term->scroll_bottom) {
                    scroll_region_up(term, term->scroll_top, term->scroll_bottom, 1);
                } else {
                    term->cursor_row++;
                }
                term->parse_state = PS_NORMAL;
            } else if (ch == 'E') {
                /* Next line */
                term->cursor_col = 0;
                if (term->cursor_row >= term->scroll_bottom) {
                    scroll_region_up(term, term->scroll_top, term->scroll_bottom, 1);
                } else {
                    term->cursor_row++;
                }
                term->parse_state = PS_NORMAL;
            } else if (ch == 'c') {
                /* RIS — full reset */
                clear_screen(term);
                term->cursor_row = 0;
                term->cursor_col = 0;
                term->scroll_top = 0;
                term->scroll_bottom = term->rows - 1;
                term->auto_wrap = 1;
                term->parse_state = PS_NORMAL;
            } else if (ch == '(' || ch == ')' || ch == '*' || ch == '+') {
                /* Character set designation — skip next byte */
                term->parse_state = PS_CHARSET;
            } else if (ch == '=') {
                /* DECKPAM — keypad application mode, ignore */
                term->parse_state = PS_NORMAL;
            } else if (ch == '>') {
                /* DECKPNM — keypad numeric mode, ignore */
                term->parse_state = PS_NORMAL;
            } else {
                LOGI("ESC unhandled: 0x%02x '%c'", ch, (ch >= 32 && ch < 127) ? ch : '?');
                term->parse_state = PS_NORMAL;
            }
            break;

        case PS_CSI:
            if (ch >= 0x40 && ch <= 0x7e) {
                /* Final byte */
                handle_csi(term, ch);
                term->parse_state = PS_NORMAL;
            } else if (term->csi_len < 63) {
                term->csi_buf[term->csi_len++] = ch;
                term->csi_buf[term->csi_len] = '\0';
            }
            break;

        case PS_CHARSET:
            /* Consume the charset designator byte (e.g. 'B' for US ASCII, '0' for DEC graphics) */
            LOGI("Charset select: '%c' (0x%02x)", ch, ch);
            term->parse_state = PS_NORMAL;
            break;

        case PS_OSC:
            /* OSC — consume until ST (ESC \) or BEL */
            if (ch == '\a') {
                term->parse_state = PS_NORMAL;
            } else if (ch == '\x1b') {
                /* Start of ST (ESC \) — use PS_ESC to handle the backslash.
                   If next char is '\', ESC handler falls through to PS_NORMAL.
                   If it's '[', we properly start a new CSI sequence. */
                term->parse_state = PS_ESC;
            }
            break;
    }
}

/* ---- public API ---- */

int terminal_start(Terminal* term, const char* shell) {
    memset(term, 0, sizeof(Terminal));
    term->master_fd = -1;
    term->child_pid = -1;
    term->cursor_visible = 1;
    term->cols = TERM_DEFAULT_COLS;
    term->rows = TERM_DEFAULT_ROWS;
    term->scroll_top = 0;
    term->scroll_bottom = term->rows - 1;
    term->auto_wrap = 1;
    term->full_dirty = 1;

    clear_screen(term);

    struct winsize ws = {
        .ws_row = term->rows,
        .ws_col = term->cols,
        .ws_xpixel = term->cols * TERM_CELL_W,
        .ws_ypixel = term->rows * TERM_CELL_H
    };

    int master;
    pid_t pid = forkpty(&master, NULL, NULL, &ws);

    if (pid < 0) {
        LOGE("forkpty failed: %s", strerror(errno));
        return -1;
    }

    if (pid == 0) {
        /* Child process */
        setenv("TERM", "xterm-256color", 1);
        setenv("COLORTERM", "truecolor", 1);
        setenv("LANG", "en_US.UTF-8", 1);

        /* Set up prefix if it exists */
        const char* prefix = "/data/data/com.vibe.os/files/usr";
        char path_buf[512];
        snprintf(path_buf, sizeof(path_buf), "%s/bin:/system/bin", prefix);
        setenv("PATH", path_buf, 1);
        setenv("PREFIX", prefix, 1);

        char home_buf[256];
        snprintf(home_buf, sizeof(home_buf), "%s/home", prefix);
        setenv("HOME", home_buf, 1);

        char tmp_buf[256];
        snprintf(tmp_buf, sizeof(tmp_buf), "%s/tmp", prefix);
        setenv("TMPDIR", tmp_buf, 1);
        setenv("CLAUDE_CODE_TMPDIR", tmp_buf, 1);
        mkdir(tmp_buf, 0755);

        char ld_buf[256];
        snprintf(ld_buf, sizeof(ld_buf), "%s/lib", prefix);
        setenv("LD_LIBRARY_PATH", ld_buf, 1);

        /* Try to chdir to home */
        if (chdir(home_buf) != 0) {
            chdir("/sdcard");
        }

        /* Restore claude wrapper (npm bin/claude is a symlink to cli.js;
           writing through it destroys cli.js — so unlink first) */
        {
            const char* wrapper = DATA_DIR "claude-wrapper.sh";
            char claude_bin[256];
            snprintf(claude_bin, sizeof(claude_bin), "%s/bin/claude", prefix);
            struct stat st;
            if (stat(wrapper, &st) == 0) {
                /* Remove symlink so we don't write through to cli.js */
                unlink(claude_bin);
                FILE* src = fopen(wrapper, "r");
                if (src) {
                    FILE* dst = fopen(claude_bin, "w");
                    if (dst) {
                        char buf[512];
                        size_t n;
                        while ((n = fread(buf, 1, sizeof(buf), src)) > 0)
                            fwrite(buf, 1, n, dst);
                        fclose(dst);
                        chmod(claude_bin, 0755);
                    }
                    fclose(src);
                }
            }
        }

        /* Use --rcfile to source our profile directly, bypassing
           /etc/profile and /etc/profile.d/ which may have Termux leftovers */
        char profile_buf[256];
        snprintf(profile_buf, sizeof(profile_buf), "%s/.profile", home_buf);
        execl(shell, shell, "--rcfile", profile_buf, NULL);
        /* Fallback */
        execl(shell, shell, "-l", NULL);
        /* If exec failed, try /system/bin/sh */
        execl("/system/bin/sh", "sh", NULL);
        _exit(127);
    }

    /* Parent */
    term->master_fd = master;
    term->child_pid = pid;
    term->alive = 1;

    /* Non-blocking reads */
    int flags = fcntl(master, F_GETFL, 0);
    fcntl(master, F_SETFL, flags | O_NONBLOCK);

    LOGI("Terminal started: pid=%d fd=%d shell=%s cols=%d rows=%d", pid, master, shell, term->cols, term->rows);
    esc_log_open();
    return 0;
}

void terminal_resize(Terminal* term, int cols, int rows) {
    if (cols < 1) cols = 1;
    if (rows < 1) rows = 1;
    if (cols > TERM_MAX_COLS) cols = TERM_MAX_COLS;
    if (rows > TERM_MAX_ROWS) rows = TERM_MAX_ROWS;

    if (cols == term->cols && rows == term->rows) return;

    term->cols = cols;
    term->rows = rows;
    term->scroll_top = 0;
    term->scroll_bottom = rows - 1;

    /* Clamp cursor */
    if (term->cursor_col >= cols) term->cursor_col = cols - 1;
    if (term->cursor_row >= rows) term->cursor_row = rows - 1;

    /* Notify PTY */
    if (term->master_fd >= 0) {
        struct winsize ws = {
            .ws_row = rows,
            .ws_col = cols,
            .ws_xpixel = cols * TERM_CELL_W,
            .ws_ypixel = rows * TERM_CELL_H
        };
        ioctl(term->master_fd, TIOCSWINSZ, &ws);
    }

    clear_screen(term);
    LOGI("Terminal resized: cols=%d rows=%d", cols, rows);
}

void terminal_destroy(Terminal* term) {
    if (term->master_fd >= 0) {
        close(term->master_fd);
        term->master_fd = -1;
    }
    if (term->child_pid > 0) {
        kill(term->child_pid, SIGTERM);
        waitpid(term->child_pid, NULL, WNOHANG);
        term->child_pid = -1;
    }
    term->alive = 0;
    LOGI("Terminal destroyed");
}

int terminal_alive(Terminal* term) {
    if (!term->alive) return 0;
    if (term->child_pid > 0) {
        int status;
        pid_t r = waitpid(term->child_pid, &status, WNOHANG);
        if (r > 0) {
            /* Child exited */
            term->alive = 0;
            LOGI("Terminal child exited: status=%d", WEXITSTATUS(status));
        }
    }
    return term->alive;
}

int terminal_read(Terminal* term) {
    if (term->master_fd < 0) return 0;

    unsigned char buf[4096];
    int total = 0;

    for (;;) {
        ssize_t n = read(term->master_fd, buf, sizeof(buf));
        if (n <= 0) break;
        for (ssize_t i = 0; i < n; i++) {
            parse_byte(term, buf[i]);
        }
        total += n;
    }

    return total;
}

void terminal_write(Terminal* term, const char* data, int len) {
    if (term->master_fd < 0 || !data || len <= 0) return;
    /* Reset scroll to bottom on user input */
    terminal_scroll_to_bottom(term);
    write(term->master_fd, data, len);
}

void terminal_send_key(Terminal* term, const char* key_name) {
    if (!key_name) return;
    const char* seq = NULL;
    if (strcmp(key_name, "up") == 0) seq = "\x1b[A";
    else if (strcmp(key_name, "down") == 0) seq = "\x1b[B";
    else if (strcmp(key_name, "right") == 0) seq = "\x1b[C";
    else if (strcmp(key_name, "left") == 0) seq = "\x1b[D";
    else if (strcmp(key_name, "home") == 0) seq = "\x1b[H";
    else if (strcmp(key_name, "end") == 0) seq = "\x1b[F";
    else if (strcmp(key_name, "pgup") == 0) seq = "\x1b[5~";
    else if (strcmp(key_name, "pgdown") == 0) seq = "\x1b[6~";
    else if (strcmp(key_name, "insert") == 0) seq = "\x1b[2~";
    else if (strcmp(key_name, "delete") == 0) seq = "\x1b[3~";
    else if (strcmp(key_name, "tab") == 0) seq = "\t";

    if (seq) {
        terminal_scroll_to_bottom(term);
        write(term->master_fd, seq, strlen(seq));
    }
}

void terminal_send_ctrl(Terminal* term, char ch) {
    if (term->master_fd < 0) return;
    char ctrl = ch & 0x1f; /* Ctrl+A = 0x01, Ctrl+C = 0x03, etc. */
    terminal_scroll_to_bottom(term);
    write(term->master_fd, &ctrl, 1);
}

void terminal_scroll_up(Terminal* term, int lines) {
    int max_scroll = term->scrollback_count;
    if (max_scroll > TERM_SCROLLBACK) max_scroll = TERM_SCROLLBACK;
    term->scroll_offset += lines;
    if (term->scroll_offset > max_scroll) term->scroll_offset = max_scroll;
    term->full_dirty = 1;
}

void terminal_scroll_down(Terminal* term, int lines) {
    term->scroll_offset -= lines;
    if (term->scroll_offset < 0) term->scroll_offset = 0;
    term->full_dirty = 1;
}

void terminal_scroll_to_bottom(Terminal* term) {
    if (term->scroll_offset > 0) {
        term->scroll_offset = 0;
        term->full_dirty = 1;
    }
}

/* ---- debug dump ---- */

/* Encode a codepoint as UTF-8, return bytes written */
static int encode_utf8(uint32_t cp, char* out) {
    if (cp < 0x80) { out[0] = cp; return 1; }
    if (cp < 0x800) { out[0] = 0xC0|(cp>>6); out[1] = 0x80|(cp&0x3F); return 2; }
    if (cp < 0x10000) { out[0] = 0xE0|(cp>>12); out[1] = 0x80|((cp>>6)&0x3F); out[2] = 0x80|(cp&0x3F); return 3; }
    out[0] = 0xF0|(cp>>18); out[1] = 0x80|((cp>>12)&0x3F); out[2] = 0x80|((cp>>6)&0x3F); out[3] = 0x80|(cp&0x3F); return 4;
}

void terminal_dump(Terminal* term, const char* path) {
    FILE* f = fopen(path, "w");
    if (!f) { LOGE("dump: can't open %s", path); return; }

    fprintf(f, "=== Terminal %dx%d cursor=(%d,%d) ===\n", term->cols, term->rows, term->cursor_row, term->cursor_col);

    for (int r = 0; r < term->rows; r++) {
        /* Line 1: visible text (UTF-8 encoded) */
        fprintf(f, "%2d|", r);
        int last_nonspace = -1;
        for (int c = 0; c < term->cols; c++) {
            if (term->cells[r][c].ch > 32) last_nonspace = c;
        }
        for (int c = 0; c <= last_nonspace; c++) {
            uint32_t ch = term->cells[r][c].ch;
            if (ch <= 32) {
                fputc(' ', f);
            } else {
                char buf[4];
                int len = encode_utf8(ch, buf);
                fwrite(buf, 1, len, f);
            }
        }
        fprintf(f, "|\n");

        /* Line 2: hex codepoints for non-ASCII cells only */
        int has_nonascii = 0;
        for (int c = 0; c <= last_nonspace; c++) {
            if (term->cells[r][c].ch > 127) { has_nonascii = 1; break; }
        }
        if (has_nonascii) {
            fprintf(f, "  ");
            for (int c = 0; c <= last_nonspace; c++) {
                uint32_t ch = term->cells[r][c].ch;
                if (ch > 127) fprintf(f, " [%d]=U+%04X", c, ch);
            }
            fprintf(f, "\n");
        }
    }
    fclose(f);
    LOGI("Terminal dumped to %s", path);
}

