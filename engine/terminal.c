/* engine/terminal.c -- VT/xterm emulator (screen, history, CSI/OSC parsing) and the env.term* bindings. Bytes in and out go through the host contract.
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "boot.h"
#include "engine.h"

static int term_clamp_int(int v, int lo, int hi);
static void term_mark_blank(BerrryTerminal *t, int row, int col);
static void term_clear_row(BerrryTerminal *t, int row);
static void term_clear_screen(BerrryTerminal *t);
static void term_reset_parser(BerrryTerminal *t);
static void term_push_history(BerrryTerminal *t, const TermCell row[TERM_MAX_COLS], uint8_t wrapped);
static void term_scroll_region_up(BerrryTerminal *t, int top, int bottom, int count);
static void term_scroll_region_down(BerrryTerminal *t, int top, int bottom, int count);
static void term_scroll_live_up(BerrryTerminal *t);
static void term_newline(BerrryTerminal *t);
static int term_is_combining(uint32_t cp);
static int term_is_wide(uint32_t cp);
static int term_cell_width(uint32_t cp);
static void term_normalize_overwrite(BerrryTerminal *t, int row, int col);
static void term_put_codepoint(BerrryTerminal *t, uint32_t cp);
static int term_parse_csi_params(const char *buf, int *params, int max_params);
static void term_clear_line_from(BerrryTerminal *t, int row, int start_col, int end_col);
static void term_enter_alt_screen(BerrryTerminal *t);
static void term_leave_alt_screen(BerrryTerminal *t);
static int term_csi_private_prefix(const char *buf);
static void term_apply_private_csi(BerrryTerminal *t, char final_ch, const int *params, int n);
static void term_reply(BerrryTerminal *t, const char *bytes, size_t length);
static void term_apply_csi(BerrryTerminal *t, char final_ch);
static void term_handle_osc(BerrryTerminal *t);
static void term_reset_escape_buffer(BerrryTerminal *t);
static void term_feed_utf8_or_control(BerrryTerminal *t, unsigned char ch);
static int term_alive(BerrryTerminal *t);
static int term_start(BerrryTerminal *t, const char *requested_shell);
static int term_write_bytes(BerrryTerminal *t, const char *data, size_t len);
static void term_send_key(BerrryTerminal *t, const char *name);
static void term_send_ctrl(BerrryTerminal *t, char ch);
static void term_scroll_up(BerrryTerminal *t, int lines);
static void term_scroll_down(BerrryTerminal *t, int lines);
static int term_id_from_args(JSContext *ctx, int argc, JSValueConst *argv, int index);
static BerrryTerminal *term_from_args(JSContext *ctx, int argc, JSValueConst *argv, int index);
static uint32_t term_display_codepoint(const TtfFont *mono, uint32_t cp);
static int term_append_utf8(const TtfFont *mono, char *buf, int pos, size_t cap, uint32_t cp);
static JSValue term_line_to_js(JSContext *ctx, const TermCell row[TERM_MAX_COLS], int cols, int copy_text);
static JSValue term_text_to_js(JSContext *ctx, BerrryTerminal *t);

static int term_clamp_int(int v, int lo, int hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static void term_mark_blank(BerrryTerminal *t, int row, int col) {
    if (!t || row < 0 || row >= TERM_MAX_ROWS || col < 0 || col >= TERM_MAX_COLS) return;
    t->cells[row][col].ch = ' ';
    t->cells[row][col].attr = 0;
    t->cells[row][col].flags = 0;
}

static void term_clear_row(BerrryTerminal *t, int row) {
    if (!t || row < 0 || row >= TERM_MAX_ROWS) return;
    for (int c = 0; c < TERM_MAX_COLS; c++) {
        term_mark_blank(t, row, c);
    }
    t->row_wrapped[row] = 0;
}

static void term_clear_screen(BerrryTerminal *t) {
    if (!t) return;
    for (int r = 0; r < TERM_MAX_ROWS; r++) {
        term_clear_row(t, r);
    }
    t->cursor_row = 0;
    t->cursor_col = 0;
    t->wrap_pending = 0;
}

void term_init_grid(BerrryTerminal *t, int cols, int rows) {
    if (!t) return;
    t->cols = term_clamp_int(cols > 0 ? cols : TERM_DEFAULT_COLS, 1, TERM_MAX_COLS);
    t->rows = term_clamp_int(rows > 0 ? rows : TERM_DEFAULT_ROWS, 1, TERM_MAX_ROWS);
    t->cursor_visible = 1;
    t->scroll_top = 0;
    t->scroll_bottom = t->rows - 1;
    t->auto_wrap = 1;
    t->origin_mode = 0;
    t->insert_mode = 0;
    t->current_attr = 0;
    t->last_printed_ch = 0;
    t->last_printed_attr = 0;
    term_clear_screen(t);
}

static void term_reset_parser(BerrryTerminal *t) {
    if (!t) return;
    t->parse_state = TERM_PS_NORMAL;
    t->csi_len = 0;
    t->osc_len = 0;
    t->utf8_remain = 0;
    t->utf8_codepoint = 0;
    t->pending_open_url[0] = '\0';
    t->pending_notify[0] = '\0';
    t->bell_pending = 0;
    t->bracketed_paste_mode = 0;
    t->mouse_mode = 0;
    t->mouse_sgr = 0;
}

void term_init(BerrryTerminal *t) {
    if (!t) return;
    memset(t, 0, sizeof(*t));
    t->master_fd = -1;
    t->child_pid = -1;
    term_init_grid(t, TERM_DEFAULT_COLS, TERM_DEFAULT_ROWS);
    term_reset_parser(t);
}

static void term_push_history(BerrryTerminal *t, const TermCell row[TERM_MAX_COLS], uint8_t wrapped) {
    if (!t || !row) return;
    int idx = t->history_count % TERM_HISTORY_ROWS;
    memcpy(t->history[idx], row, sizeof(TermCell) * TERM_MAX_COLS);
    t->history_wrapped[idx] = wrapped;
    t->history_cols[idx] = t->cols;
    t->history_count++;
}

static void term_scroll_region_up(BerrryTerminal *t, int top, int bottom, int count) {
    if (!t || count <= 0) return;
    top = term_clamp_int(top, 0, t->rows - 1);
    bottom = term_clamp_int(bottom, 0, t->rows - 1);
    if (bottom < top) return;
    int height = bottom - top + 1;
    if (count > height) count = height;

    if (top == 0 && bottom == t->rows - 1 && !t->using_alt_screen) {
        for (int i = 0; i < count; i++) {
            term_push_history(t, t->cells[top + i], t->row_wrapped[top + i]);
        }
    }

    for (int r = top; r <= bottom - count; r++) {
        memcpy(t->cells[r], t->cells[r + count], sizeof(TermCell) * TERM_MAX_COLS);
        t->row_wrapped[r] = t->row_wrapped[r + count];
    }
    for (int r = bottom - count + 1; r <= bottom; r++) {
        term_clear_row(t, r);
    }
}

static void term_scroll_region_down(BerrryTerminal *t, int top, int bottom, int count) {
    if (!t || count <= 0) return;
    top = term_clamp_int(top, 0, t->rows - 1);
    bottom = term_clamp_int(bottom, 0, t->rows - 1);
    if (bottom < top) return;
    int height = bottom - top + 1;
    if (count > height) count = height;

    for (int r = bottom; r >= top + count; r--) {
        memcpy(t->cells[r], t->cells[r - count], sizeof(TermCell) * TERM_MAX_COLS);
        t->row_wrapped[r] = t->row_wrapped[r - count];
    }
    for (int r = top; r < top + count; r++) {
        term_clear_row(t, r);
    }
}

static void term_scroll_live_up(BerrryTerminal *t) {
    if (!t) return;
    term_scroll_region_up(t, 0, t->rows - 1, 1);
}

static void term_newline(BerrryTerminal *t) {
    if (!t) return;
    t->scroll_offset = 0;
    t->wrap_pending = 0;
    if (t->cursor_row >= t->scroll_bottom) {
        t->cursor_row = t->scroll_bottom;
        term_scroll_region_up(t, t->scroll_top, t->scroll_bottom, 1);
    } else {
        t->cursor_row++;
    }
}

static int term_is_combining(uint32_t cp) {
    return (cp >= 0x0300 && cp <= 0x036F) ||
           (cp >= 0x1AB0 && cp <= 0x1AFF) ||
           (cp >= 0x1DC0 && cp <= 0x1DFF) ||
           (cp >= 0x20D0 && cp <= 0x20FF) ||
           (cp >= 0xFE20 && cp <= 0xFE2F);
}

static int term_is_wide(uint32_t cp) {
    return (cp >= 0x1100 && cp <= 0x115F) ||
           (cp >= 0x2329 && cp <= 0x232A) ||
           (cp >= 0x2E80 && cp <= 0xA4CF) ||
           (cp >= 0xAC00 && cp <= 0xD7A3) ||
           (cp >= 0xF900 && cp <= 0xFAFF) ||
           (cp >= 0xFE10 && cp <= 0xFE19) ||
           (cp >= 0xFE30 && cp <= 0xFE6F) ||
           (cp >= 0xFF00 && cp <= 0xFF60) ||
           (cp >= 0xFFE0 && cp <= 0xFFE6) ||
           (cp >= 0x1F300 && cp <= 0x1FAFF) ||
           (cp >= 0x20000 && cp <= 0x3FFFD);
}

static int term_cell_width(uint32_t cp) {
    if (cp == 0) return 1;
    if (cp < 32) return 0;
    if (term_is_combining(cp)) return 0;
    if (term_is_wide(cp)) return 2;
    return 1;
}

static void term_normalize_overwrite(BerrryTerminal *t, int row, int col) {
    if (!t || row < 0 || row >= t->rows || col < 0 || col >= t->cols) return;
    if ((t->cells[row][col].flags & CELL_CONTINUATION) && col > 0) {
        term_mark_blank(t, row, col - 1);
        term_mark_blank(t, row, col);
    } else if (col + 1 < t->cols && (t->cells[row][col + 1].flags & CELL_CONTINUATION)) {
        term_mark_blank(t, row, col);
        term_mark_blank(t, row, col + 1);
    }
}

static void term_put_codepoint(BerrryTerminal *t, uint32_t cp) {
    if (!t) return;
    t->scroll_offset = 0;
    if (cp == 0) cp = ' ';
    int width = term_cell_width(cp);
    if (width == 0) return;

    if (t->wrap_pending && t->auto_wrap) {
        t->row_wrapped[t->cursor_row] = t->cols;
        t->cursor_col = 0;
        term_newline(t);
    }
    if (width == 2 && t->cursor_col == t->cols - 1 && t->auto_wrap) {
        t->row_wrapped[t->cursor_row] = t->cursor_col;
        t->cursor_col = 0;
        term_newline(t);
    }
    if (t->cursor_col >= t->cols) {
        if (t->auto_wrap) {
            t->row_wrapped[t->cursor_row] = t->cols;
            t->cursor_col = 0;
            term_newline(t);
        } else {
            t->cursor_col = t->cols - 1;
            t->wrap_pending = 0;
        }
    }

    int row = term_clamp_int(t->cursor_row, 0, t->rows - 1);
    int col = term_clamp_int(t->cursor_col, 0, t->cols - 1);
    if (t->insert_mode && col < t->cols - 1) {
        for (int c = t->cols - 1; c > col; c--) {
            t->cells[row][c] = t->cells[row][c - 1];
        }
    }

    term_normalize_overwrite(t, row, col);
    t->cells[row][col].ch = cp;
    t->cells[row][col].attr = t->current_attr;
    t->cells[row][col].flags = 0;
    t->last_printed_ch = cp;
    t->last_printed_attr = t->current_attr;

    if (width == 2 && col + 1 < t->cols) {
        t->cells[row][col + 1].ch = ' ';
        t->cells[row][col + 1].attr = t->current_attr;
        t->cells[row][col + 1].flags = CELL_CONTINUATION;
    }

    if (width == 2) {
        if (col + 1 >= t->cols - 1) {
            t->cursor_col = t->cols - 1;
            t->wrap_pending = 1;
        } else {
            t->cursor_col = col + 2;
            t->wrap_pending = 0;
        }
    } else if (col >= t->cols - 1) {
        t->cursor_col = t->cols - 1;
        t->wrap_pending = 1;
    } else {
        t->cursor_col = col + 1;
        t->wrap_pending = 0;
    }
}

/* Every CSI parameter is clamped to this (xterm does the same): a program
 * printing ESC[99999999999b can neither overflow the int nor ask for more
 * than a terminal could ever hold. */
#define TERM_CSI_PARAM_MAX 65535

static int term_parse_csi_params(const char *buf, int *params, int max_params) {
    int count = 0;
    int value = 0;
    int have = 0;
    for (const char *p = buf; p && *p; p++) {
        if (*p == '?' || *p == '<' || *p == '>' || *p == '=') {
            continue;
        }
        if (*p >= '0' && *p <= '9') {
            value = value * 10 + (*p - '0');
            if (value > TERM_CSI_PARAM_MAX) value = TERM_CSI_PARAM_MAX;
            have = 1;
            continue;
        }
        if (*p == ';' || *p == ':') {
            if (count < max_params) {
                params[count++] = have ? value : 0;
            }
            value = 0;
            have = 0;
            continue;
        }
    }
    if ((have || count > 0) && count < max_params) {
        params[count++] = have ? value : 0;
    }
    return count;
}

static void term_clear_line_from(BerrryTerminal *t, int row, int start_col, int end_col) {
    if (!t || row < 0 || row >= t->rows) return;
    start_col = term_clamp_int(start_col, 0, t->cols - 1);
    end_col = term_clamp_int(end_col, 0, t->cols - 1);
    if (end_col < start_col) return;
    for (int c = start_col; c <= end_col; c++) {
        term_mark_blank(t, row, c);
    }
}

static void term_enter_alt_screen(BerrryTerminal *t) {
    if (!t || t->using_alt_screen) return;
    memcpy(t->alt_cells, t->cells, sizeof(t->cells));
    memcpy(t->alt_row_wrapped, t->row_wrapped, sizeof(t->row_wrapped));
    t->dec_saved_row = t->cursor_row;
    t->dec_saved_col = t->cursor_col;
    t->dec_saved_wrap_pending = t->wrap_pending;
    term_clear_screen(t);
    t->using_alt_screen = 1;
}

static void term_leave_alt_screen(BerrryTerminal *t) {
    if (!t || !t->using_alt_screen) return;
    memcpy(t->cells, t->alt_cells, sizeof(t->cells));
    memcpy(t->row_wrapped, t->alt_row_wrapped, sizeof(t->row_wrapped));
    t->cursor_row = term_clamp_int(t->dec_saved_row, 0, t->rows - 1);
    t->cursor_col = term_clamp_int(t->dec_saved_col, 0, t->cols - 1);
    t->using_alt_screen = 0;
    t->wrap_pending = t->dec_saved_wrap_pending;
}

static int term_csi_private_prefix(const char *buf) {
    if (!buf || !buf[0]) return 0;
    return buf[0] == '?' || buf[0] == '<' || buf[0] == '>' || buf[0] == '=';
}

static void term_apply_private_csi(BerrryTerminal *t, char final_ch, const int *params, int n) {
    if (!t || t->csi_buf[0] != '?') return;
    if (final_ch != 'h' && final_ch != 'l') return;
    int set = final_ch == 'h';
    for (int i = 0; i < n; i++) {
        switch (params[i]) {
            case 6:
                t->origin_mode = set ? 1 : 0;
                t->cursor_row = set ? t->scroll_top : 0;
                t->cursor_col = 0;
                t->wrap_pending = 0;
                break;
            case 7:
                t->auto_wrap = set ? 1 : 0;
                break;
            case 25:
                t->cursor_visible = set ? 1 : 0;
                break;
            case 47:
            case 1047:
            case 1049:
                if (set) term_enter_alt_screen(t);
                else term_leave_alt_screen(t);
                break;
            case 2004:
                t->bracketed_paste_mode = set ? 1 : 0;
                break;
            case 1000:
            case 1002:
            case 1003:
                if (set) t->mouse_mode = params[i];
                else if (t->mouse_mode == params[i]) t->mouse_mode = 0;
                break;
            case 1006:
                t->mouse_sgr = set ? 1 : 0;
                break;
            case 2026:
                if (set && !t->sync_output_mode) t->sync_output_since_ms = monotonic_ms();
                t->sync_output_mode = set ? 1 : 0;
                break;
            default:
                break;
        }
    }
}

static void term_reply(BerrryTerminal *t, const char *bytes, size_t length) {
    if (!t || t->master_fd < 0) return;
    const BerrryHost *host = berrry_engine_host();
    if (host->term_reply) host->term_reply(t, bytes, length);
    else if (host->term_write) (void)host->term_write(t, bytes, length);
}

static void term_apply_csi(BerrryTerminal *t, char final_ch) {
    if (!t) return;
    int params[16] = {0};
    int nparam = term_parse_csi_params(t->csi_buf, params, 16);
    int n = nparam > 0 && params[0] > 0 ? params[0] : 1;

    if (term_csi_private_prefix(t->csi_buf)) {
        term_apply_private_csi(t, final_ch, params, nparam);
        return;
    }

    switch (final_ch) {
        case 'A':
            t->cursor_row = term_clamp_int(t->cursor_row - n, t->origin_mode ? t->scroll_top : 0, t->rows - 1);
            t->wrap_pending = 0;
            break;
        case 'B':
            t->cursor_row = term_clamp_int(t->cursor_row + n, t->origin_mode ? t->scroll_top : 0, t->rows - 1);
            t->wrap_pending = 0;
            break;
        case 'C':
        case 'a':
            t->cursor_col = term_clamp_int(t->cursor_col + n, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        case 'D':
            t->cursor_col = term_clamp_int(t->cursor_col - n, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        case 'E':
            t->cursor_row = term_clamp_int(t->cursor_row + n, 0, t->rows - 1);
            t->cursor_col = 0;
            t->wrap_pending = 0;
            break;
        case 'F':
            t->cursor_row = term_clamp_int(t->cursor_row - n, 0, t->rows - 1);
            t->cursor_col = 0;
            t->wrap_pending = 0;
            break;
        case 'G':
        case '`':
            t->cursor_col = term_clamp_int(n - 1, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        case 'H':
        case 'f': {
            int row_base = t->origin_mode ? t->scroll_top : 0;
            int row = row_base + ((nparam > 0 && params[0] > 0 ? params[0] : 1) - 1);
            int col = (nparam > 1 && params[1] > 0 ? params[1] : 1) - 1;
            t->cursor_row = term_clamp_int(row, 0, t->rows - 1);
            t->cursor_col = term_clamp_int(col, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        }
        case 'd':
            t->cursor_row = term_clamp_int((t->origin_mode ? t->scroll_top : 0) + n - 1, 0, t->rows - 1);
            t->wrap_pending = 0;
            break;
        case 'J':
            if (nparam == 0 || params[0] == 0) {
                term_clear_line_from(t, t->cursor_row, t->cursor_col, t->cols - 1);
                for (int r = t->cursor_row + 1; r < t->rows; r++) term_clear_row(t, r);
            } else if (params[0] == 1) {
                for (int r = 0; r < t->cursor_row; r++) term_clear_row(t, r);
                term_clear_line_from(t, t->cursor_row, 0, t->cursor_col);
            } else if (params[0] == 2 || params[0] == 3) {
                term_clear_screen(t);
            }
            break;
        case 'K':
            if (nparam == 0 || params[0] == 0) {
                term_clear_line_from(t, t->cursor_row, t->cursor_col, t->cols - 1);
            } else if (params[0] == 1) {
                term_clear_line_from(t, t->cursor_row, 0, t->cursor_col);
            } else if (params[0] == 2) {
                term_clear_line_from(t, t->cursor_row, 0, t->cols - 1);
            }
            break;
        case 'L':
            term_scroll_region_down(t, t->cursor_row, t->scroll_bottom, n);
            break;
        case 'M':
            term_scroll_region_up(t, t->cursor_row, t->scroll_bottom, n);
            break;
        case 'P':
            if (n > t->cols - t->cursor_col) n = t->cols - t->cursor_col;
            for (int c = t->cursor_col; c < t->cols - n; c++) t->cells[t->cursor_row][c] = t->cells[t->cursor_row][c + n];
            for (int c = t->cols - n; c < t->cols; c++) term_mark_blank(t, t->cursor_row, c);
            break;
        case '@':
            if (n > t->cols - t->cursor_col) n = t->cols - t->cursor_col;
            for (int c = t->cols - 1; c >= t->cursor_col + n; c--) t->cells[t->cursor_row][c] = t->cells[t->cursor_row][c - n];
            for (int c = t->cursor_col; c < t->cursor_col + n && c < t->cols; c++) term_mark_blank(t, t->cursor_row, c);
            break;
        case 'S':
            term_scroll_region_up(t, t->scroll_top, t->scroll_bottom, n);
            break;
        case 'T':
            term_scroll_region_down(t, t->scroll_top, t->scroll_bottom, n);
            break;
        case 'I':
            t->cursor_col = term_clamp_int(((t->cursor_col / 8) + n) * 8, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        case 'Z':
            t->cursor_col = term_clamp_int(((t->cursor_col / 8) - n) * 8, 0, t->cols - 1);
            t->wrap_pending = 0;
            break;
        case 'X':
            for (int c = t->cursor_col; c < t->cursor_col + n && c < t->cols; c++) term_mark_blank(t, t->cursor_row, c);
            break;
        case 'b': {
            uint8_t saved_attr = t->current_attr;
            t->current_attr = t->last_printed_attr;
            /* REP: more than a screenful only scrolls the same character
             * through; cap it so ESC[65535b can't spin the render thread. */
            int cells = t->cols * t->rows;
            if (cells > 0 && n > cells) n = cells;
            for (int i = 0; i < n; i++) term_put_codepoint(t, t->last_printed_ch ? t->last_printed_ch : ' ');
            t->current_attr = saved_attr;
            break;
        }
        case 'm':
            if (nparam == 0) t->current_attr = 0;
            for (int i = 0; i < nparam; i++) {
                switch (params[i]) {
                    case 0: t->current_attr = 0; break;
                    case 1: t->current_attr |= ATTR_BOLD; break;
                    case 2: t->current_attr |= ATTR_DIM; break;
                    case 7: t->current_attr |= ATTR_INVERSE; break;
                    case 21:
                    case 22: t->current_attr &= (uint8_t)~(ATTR_BOLD | ATTR_DIM); break;
                    case 27: t->current_attr &= (uint8_t)~ATTR_INVERSE; break;
                    case 38:
                    case 48:
                        if (i + 1 < nparam && params[i + 1] == 2) i += 4;
                        else if (i + 1 < nparam && params[i + 1] == 5) i += 2;
                        break;
                    default:
                        break;
                }
            }
            break;
        case 'n':
            if (n == 6 && t->master_fd >= 0) {
                char reply[32];
                int len = snprintf(reply, sizeof(reply), "\x1b[%d;%dR", t->cursor_row + 1, t->cursor_col + 1);
                term_reply(t, reply, (size_t)len);
            }
            break;
        case 'r':
            t->scroll_top = (nparam > 0 && params[0] > 0) ? params[0] - 1 : 0;
            t->scroll_bottom = (nparam > 1 && params[1] > 0) ? params[1] - 1 : t->rows - 1;
            t->scroll_top = term_clamp_int(t->scroll_top, 0, t->rows - 1);
            t->scroll_bottom = term_clamp_int(t->scroll_bottom, 0, t->rows - 1);
            if (t->scroll_top > t->scroll_bottom) {
                t->scroll_top = 0;
                t->scroll_bottom = t->rows - 1;
            }
            t->cursor_row = t->origin_mode ? t->scroll_top : 0;
            t->cursor_col = 0;
            t->wrap_pending = 0;
            break;
        case 'h':
            for (int i = 0; i < nparam; i++) if (params[i] == 4) t->insert_mode = 1;
            break;
        case 'l':
            for (int i = 0; i < nparam; i++) if (params[i] == 4) t->insert_mode = 0;
            break;
        case 's':
            t->csi_saved_row = t->cursor_row;
            t->csi_saved_col = t->cursor_col;
            t->csi_saved_wrap_pending = t->wrap_pending;
            break;
        case 'u':
            t->cursor_row = term_clamp_int(t->csi_saved_row, 0, t->rows - 1);
            t->cursor_col = term_clamp_int(t->csi_saved_col, 0, t->cols - 1);
            t->wrap_pending = t->csi_saved_wrap_pending;
            break;
        case 'c':
            if (t->master_fd >= 0) {
                const char *reply = "\x1b[?1;2c";
                term_reply(t, reply, strlen(reply));
            }
            break;
        default:
            break;
    }
}

static void term_handle_osc(BerrryTerminal *t) {
    if (!t) return;
    t->osc_buf[t->osc_len] = '\0';
    const char *prefix = "9;9;open-url=";
    size_t prefix_len = strlen(prefix);
    if (strncmp(t->osc_buf, prefix, prefix_len) == 0) {
        snprintf(t->pending_open_url, sizeof(t->pending_open_url), "%s", t->osc_buf + prefix_len);
        return;
    }
    /* Desktop notifications ring the bell with a message (env.termConsumeNotify):
     *   OSC 9 ; text                      iTerm2 / Windows Terminal
     *   OSC 777 ; notify ; title ; body   rxvt / VTE
     * "9;<digits>;..." and "9;<digits>" are ConEmu commands (9;4 progress,
     * the 9;9 above), not messages. */
    const char *msg = NULL;
    int title_len = 0;
    if (t->osc_buf[0] == '9' && t->osc_buf[1] == ';') {
        const char *p = t->osc_buf + 2;
        while (*p >= '0' && *p <= '9') p++;
        if (p == t->osc_buf + 2 || (*p != ';' && *p != '\0')) msg = t->osc_buf + 2;
    } else if (strncmp(t->osc_buf, "777;notify;", 11) == 0) {
        msg = t->osc_buf + 11;
        const char *semi = strchr(msg, ';');
        if (semi) { title_len = (int)(semi - msg); msg = semi + 1; }
    }
    if (msg) {
        if (title_len > 0)
            snprintf(t->pending_notify, sizeof(t->pending_notify), "%.*s: %s",
                     title_len, t->osc_buf + 11, msg);
        else
            snprintf(t->pending_notify, sizeof(t->pending_notify), "%s", msg);
        t->bell_pending = 1;
    }
}

static void term_reset_escape_buffer(BerrryTerminal *t) {
    if (!t) return;
    t->parse_state = TERM_PS_NORMAL;
    t->csi_len = 0;
    t->osc_len = 0;
}

static void term_feed_utf8_or_control(BerrryTerminal *t, unsigned char ch) {
    if (t->utf8_remain > 0) {
        if (ch >= 0x80 && ch <= 0xbf) {
            t->utf8_codepoint = (t->utf8_codepoint << 6) | (uint32_t)(ch & 0x3f);
            t->utf8_remain--;
            if (t->utf8_remain == 0) term_put_codepoint(t, t->utf8_codepoint);
            return;
        }
        t->utf8_remain = 0;
        t->utf8_codepoint = 0;
    }

    if (ch == 0x1b) {
        t->parse_state = TERM_PS_ESC;
    } else if (ch == '\r') {
        t->cursor_col = 0;
        t->wrap_pending = 0;
    } else if (ch == '\n' || ch == '\v' || ch == '\f') {
        t->row_wrapped[t->cursor_row] = 0;
        term_newline(t);
    } else if (ch == '\b' || ch == 0x7f) {
        if (t->cursor_col > 0) t->cursor_col--;
        t->wrap_pending = 0;
    } else if (ch == '\t') {
        int next = ((t->cursor_col / 8) + 1) * 8;
        t->cursor_col = term_clamp_int(next, 0, t->cols - 1);
        t->wrap_pending = 0;
    } else if (ch == '\a') {
        t->bell_pending = 1;
    } else if (ch >= 32 && ch < 127) {
        term_put_codepoint(t, ch);
    } else if (ch >= 0xc2 && ch < 0xe0) {
        t->utf8_remain = 1;
        t->utf8_codepoint = (uint32_t)(ch & 0x1f);
    } else if (ch >= 0xe0 && ch < 0xf0) {
        t->utf8_remain = 2;
        t->utf8_codepoint = (uint32_t)(ch & 0x0f);
    } else if (ch >= 0xf0 && ch < 0xf5) {
        t->utf8_remain = 3;
        t->utf8_codepoint = (uint32_t)(ch & 0x07);
    } else {
        t->utf8_remain = 0;
        t->utf8_codepoint = 0;
    }
}

void term_feed_byte(BerrryTerminal *t, unsigned char ch) {
    if (!t) return;
    // CAN/SUB abort CSI, OSC and other incomplete sequences without printing.
    if (ch == 0x18 || ch == 0x1a) {
        term_reset_escape_buffer(t);
        t->utf8_remain = 0; t->utf8_codepoint = 0;
        return;
    }
    switch (t->parse_state) {
        case TERM_PS_NORMAL:
            term_feed_utf8_or_control(t, ch);
            break;
        case TERM_PS_ESC:
            if (ch == '[') {
                t->parse_state = TERM_PS_CSI;
                t->csi_len = 0;
                t->csi_buf[0] = '\0';
            } else if (ch == ']') {
                t->parse_state = TERM_PS_OSC;
                t->osc_len = 0;
                t->osc_buf[0] = '\0';
            } else if (ch == 'P' || ch == '^' || ch == '_') {
                t->parse_state = TERM_PS_DCS;
            } else if (ch == '7') {
                t->dec_saved_row = t->cursor_row;
                t->dec_saved_col = t->cursor_col;
                t->dec_saved_wrap_pending = t->wrap_pending;
                term_reset_escape_buffer(t);
            } else if (ch == '8') {
                t->cursor_row = term_clamp_int(t->dec_saved_row, 0, t->rows - 1);
                t->cursor_col = term_clamp_int(t->dec_saved_col, 0, t->cols - 1);
                t->wrap_pending = t->dec_saved_wrap_pending;
                term_reset_escape_buffer(t);
            } else if (ch == 'M') {
                if (t->cursor_row <= t->scroll_top) term_scroll_region_down(t, t->scroll_top, t->scroll_bottom, 1);
                else t->cursor_row--;
                term_reset_escape_buffer(t);
            } else if (ch == 'D') {
                t->row_wrapped[t->cursor_row] = 0;
                term_newline(t);
                term_reset_escape_buffer(t);
            } else if (ch == 'E') {
                t->row_wrapped[t->cursor_row] = 0;
                t->cursor_col = 0;
                term_newline(t);
                term_reset_escape_buffer(t);
            } else if (ch == 'c') {
                int cols = t->cols;
                int rows = t->rows;
                term_init_grid(t, cols, rows);
                term_reset_parser(t);
            } else if (ch == '(' || ch == ')' || ch == '*' || ch == '+') {
                t->parse_state = TERM_PS_CHARSET;
            } else {
                term_reset_escape_buffer(t);
            }
            break;
        case TERM_PS_CSI:
            if (ch >= 0x40 && ch <= 0x7e) {
                t->csi_buf[t->csi_len] = '\0';
                term_apply_csi(t, (char)ch);
                term_reset_escape_buffer(t);
            } else if (t->csi_len < (int)sizeof(t->csi_buf) - 1) {
                t->csi_buf[t->csi_len++] = (char)ch;
                t->csi_buf[t->csi_len] = '\0';
            }
            break;
        case TERM_PS_OSC:
            if (ch == '\a') {
                term_handle_osc(t);
                term_reset_escape_buffer(t);
            } else if (ch == 0x1b) {
                t->parse_state = TERM_PS_OSC_ESC;
            } else if (t->osc_len < (int)sizeof(t->osc_buf) - 1) {
                t->osc_buf[t->osc_len++] = (char)ch;
            }
            break;
        case TERM_PS_OSC_ESC:
            if (ch == '\\') term_handle_osc(t);
            term_reset_escape_buffer(t);
            break;
        case TERM_PS_DCS:
            if (ch == 0x1b) t->parse_state = TERM_PS_DCS_ESC;
            else if (ch == 0x9c) term_reset_escape_buffer(t);
            break;
        case TERM_PS_DCS_ESC:
            term_reset_escape_buffer(t);
            break;
        case TERM_PS_CHARSET:
            term_reset_escape_buffer(t);
            break;
        default:
            term_reset_escape_buffer(t);
            break;
    }
}

/* The process behind a terminal belongs to the host (a forkpty child on
 * Kindle, an ios_system job on iOS); the engine keeps the VT state and reads
 * output from master_fd. See BerrryHost.term_* in berrry_host.h. */
static int term_alive(BerrryTerminal *t) {
    const BerrryHost *host = berrry_engine_host();
    return t && host->term_alive ? host->term_alive(t) : 0;
}

void term_destroy(BerrryTerminal *t) {
    if (!t) return;
    const BerrryHost *host = berrry_engine_host();
    if (host->term_stop) host->term_stop(t);
    if (t->master_fd >= 0) {
        close(t->master_fd);
    }
    term_init(t);
}

static int term_start(BerrryTerminal *t, const char *requested_shell) {
    if (!t) return -1;
    term_destroy(t);
    const BerrryHost *host = berrry_engine_host();
    if (!host->term_start) {
        errno = ENOSYS;
        return -1;
    }
    return host->term_start(t, requested_shell);
}
#define TERM_READ_CAP (256 * 1024)

int term_read_pending(BerrryTerminal *t) {
    if (!t || t->master_fd < 0) return 0;
    berrry_check_terminal_off_main("pty read");
    int total = 0;
    unsigned char buf[4096];
    /* A child writing as fast as we read (yes, cat of a big file) must not
     * hold the host loop: take at most this much per call, the rest next tick. */
    while (total < TERM_READ_CAP) {
        ssize_t n = read(t->master_fd, buf, sizeof(buf));
        if (n > 0) {
            total += (int)n;
            for (ssize_t i = 0; i < n; i++) {
                term_feed_byte(t, buf[i]);
            }
            continue;
        }
        if (n == 0) {
            t->alive = 0;
            break;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
            break;
        }
        if (errno == EIO) {
            t->alive = 0;
            break;
        }
        break;
    }
    (void)term_alive(t);
    return total;
}

int drain_terminal_output(Runner *r) {
    if (!r || !r->terminals) return 0;
    int total = 0;
    for (int i = 0; i < MAX_TERMINALS; i++) {
        BerrryTerminal *term = &r->terminals[i];
        if (!term || !term->alive || term->master_fd < 0) {
            continue;
        }
        int got = term_read_pending(term);
        if (got <= 0) {
            continue;
        }
        /* Synchronized output (DEC 2026): a TUI brackets each frame so the
         * screen never shows half of one. Bytes read inside an open bracket
         * don't ask for a repaint; the read that closes it does. A bracket
         * left open (a crashed app) stops holding after a moment. */
        if (!(term->sync_output_mode && monotonic_ms() - term->sync_output_since_ms < 250))
            total += got;
        if (r->key_trace_write_id > 0) {
            printf("key_trace id=%d phase=pty_read tab=%d bytes=%d hit=%s dt=%lld\n",
                   r->key_trace_write_id, i, got,
                   r->key_trace_write_hit[0] ? r->key_trace_write_hit : "(none)",
                   monotonic_ms() - r->key_trace_write_start_ms);
        } else {
            printf("pty_read tab=%d bytes=%d\n", i, got);
        }
        fflush(stdout);
    }
    return total;
}

static int term_write_bytes(BerrryTerminal *t, const char *data, size_t len) {
    if (!t || t->master_fd < 0 || !data) return 0;
    const BerrryHost *host = berrry_engine_host();
    return host->term_write ? host->term_write(t, data, len) : 0;
}

static void term_send_key(BerrryTerminal *t, const char *name) {
    if (!name) return;
    const char *seq = NULL;
    if (strcmp(name, "up") == 0) seq = "\x1b[A";
    else if (strcmp(name, "down") == 0) seq = "\x1b[B";
    else if (strcmp(name, "right") == 0) seq = "\x1b[C";
    else if (strcmp(name, "left") == 0) seq = "\x1b[D";
    else if (strcmp(name, "home") == 0) seq = "\x1b[H";
    else if (strcmp(name, "end") == 0) seq = "\x1b[F";
    else if (strcmp(name, "pgup") == 0 || strcmp(name, "pageup") == 0) seq = "\x1b[5~";
    else if (strcmp(name, "pgdown") == 0 || strcmp(name, "pagedown") == 0) seq = "\x1b[6~";
    else if (strcmp(name, "delete") == 0 || strcmp(name, "del") == 0) seq = "\x1b[3~";
    else if (strcmp(name, "tab") == 0) seq = "\t";
    if (seq) term_write_bytes(t, seq, strlen(seq));
}

static void term_send_ctrl(BerrryTerminal *t, char ch) {
    if (!t || !ch) return;
    unsigned char lower = (unsigned char)tolower((unsigned char)ch);
    if (lower >= 'a' && lower <= 'z') {
        char out = (char)(lower - 'a' + 1);
        const BerrryHost *host = berrry_engine_host();
        if (host->term_control) {
            host->term_control(t, (unsigned char)out);
        } else {
            term_write_bytes(t, &out, 1);
        }
    }
}

void term_resize(BerrryTerminal *t, int cols, int rows) {
    if (!t) return;
    cols = term_clamp_int(cols, 1, TERM_MAX_COLS);
    rows = term_clamp_int(rows, 1, TERM_MAX_ROWS);
    if (cols == t->cols && rows == t->rows) return;
    /* A full-screen region follows the new size; a narrower one an app set
     * (DECSTBM) is only clamped below. */
    if (t->scroll_top == 0 && t->scroll_bottom == t->rows - 1) t->scroll_bottom = rows - 1;
    t->cols = cols;
    t->rows = rows;
    t->cursor_row = term_clamp_int(t->cursor_row, 0, t->rows - 1);
    t->cursor_col = term_clamp_int(t->cursor_col, 0, t->cols - 1);
    t->scroll_top = term_clamp_int(t->scroll_top, 0, t->rows - 1);
    t->scroll_bottom = term_clamp_int(t->scroll_bottom, 0, t->rows - 1);
    if (t->scroll_top > t->scroll_bottom) {
        t->scroll_top = 0;
        t->scroll_bottom = t->rows - 1;
    }
    const BerrryHost *host = berrry_engine_host();
    if (t->master_fd >= 0 && host->term_resize) {
        host->term_resize(t, cols, rows);
    }
}

static void term_scroll_up(BerrryTerminal *t, int lines) {
    if (!t || lines <= 0) return;
    int max = t->history_count < TERM_HISTORY_ROWS ? t->history_count : TERM_HISTORY_ROWS;
    t->scroll_offset += lines;
    if (t->scroll_offset > max) t->scroll_offset = max;
}

static void term_scroll_down(BerrryTerminal *t, int lines) {
    if (!t || lines <= 0) return;
    t->scroll_offset -= lines;
    if (t->scroll_offset < 0) t->scroll_offset = 0;
}

static int term_id_from_args(JSContext *ctx, int argc, JSValueConst *argv, int index) {
    if (argc > index) {
        int32_t id = 0;
        JS_ToInt32(ctx, &id, argv[index]);
        if (id >= 0 && id < MAX_TERMINALS) return (int)id;
    }
    return 0;
}

static BerrryTerminal *term_from_args(JSContext *ctx, int argc, JSValueConst *argv, int index) {
    Runner *r = runner(ctx);
    if (!r || !r->terminals) return NULL;
    int id = term_id_from_args(ctx, argc, argv, index);
    return &r->terminals[id];
}

JSValue js_env_term_start(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    const char *shell = argc > 0 ? JS_ToCString(ctx, argv[0]) : NULL;
    char shell_log[256];
    snprintf(shell_log, sizeof(shell_log), "%s", shell ? shell : "(default)");
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 1);
    int ok = term_start(t, shell) == 0;
    if (shell) JS_FreeCString(ctx, shell);
    printf("term_start id=%d ok=%d pid=%ld shell=%s\n",
           term_id_from_args(ctx, argc, argv, 1), ok ? 1 : 0, (long)t->child_pid,
           shell_log);
    return JS_NewBool(ctx, ok);
}
JSValue js_env_term_execute(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1 || !JS_IsArray(ctx, argv[0])) return JS_ThrowTypeError(ctx, "termExecute requires argv");
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 1);
    JSValue encoded = JS_JSONStringify(ctx, argv[0], JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(encoded)) return encoded;
    const char *json = JS_ToCString(ctx, encoded);
    const BerrryHost *host = berrry_engine_host();
    int ok = json && t && t->master_fd >= 0 && host->term_execute ? host->term_execute(t, json) : 0;
    JS_FreeCString(ctx, json); JS_FreeValue(ctx, encoded);
    return JS_NewBool(ctx, ok);
}

/* Should terminal input (what the user types: commands, passwords) reach
 * the log? Only when verbose logs are asked for (berrry_verbose_logs,
 * engine/boot.c). Read per call so it can be flipped without a restart. */
int berrry_term_log_enabled(void) {
    return berrry_verbose_logs();
}

JSValue js_env_term_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    Runner *r = runner(ctx);
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 1);
    size_t len = 0;
    const char *data = JS_ToCStringLen(ctx, &len, argv[0]);
    if (data) {
        int tab_id = term_id_from_args(ctx, argc, argv, 1);
        int log_input = berrry_term_log_enabled();
        char hex[32] = "-";
        if (log_input) hex_preview(data, len, hex, sizeof(hex));
        if (r && r->key_trace_active_id > 0) {
            r->key_trace_write_id = r->key_trace_active_id;
            r->key_trace_write_start_ms = r->key_trace_active_start_ms;
            snprintf(r->key_trace_write_hit, sizeof(r->key_trace_write_hit), "%s",
                     r->key_trace_active_hit);
            printf("key_trace id=%d phase=term_write tab=%d len=%zu hex=%s dt=%lld\n",
                   r->key_trace_active_id, tab_id, len, hex,
                   monotonic_ms() - r->key_trace_active_start_ms);
        } else if (log_input) {
            printf("term_write tab=%d len=%zu hex=%s\n", tab_id, len, hex);
        }
        fflush(stdout);
        int accepted = term_write_bytes(t, data, len);
        JS_FreeCString(ctx, data);
        if (berrry_engine_host()->term_write_returns_status) {
            return JS_NewBool(ctx, accepted);
        }
    }
    return JS_UNDEFINED;
}

JSValue js_env_term_paste(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 1);
    if (!t || !t->bracketed_paste_mode) return js_env_term_write(ctx, this_val, argc, argv);
    if (argc < 1) return JS_UNDEFINED;
    size_t length = 0;
    const char *text = JS_ToCStringLen(ctx, &length, argv[0]);
    if (!text) return JS_EXCEPTION;
    if (!length) { JS_FreeCString(ctx, text); return JS_TRUE; }
    if (length > SIZE_MAX - 12) { JS_FreeCString(ctx, text); return JS_ThrowOutOfMemory(ctx); }
    char *framed = malloc(length + 12);
    if (!framed) { JS_FreeCString(ctx, text); return JS_ThrowOutOfMemory(ctx); }
    memcpy(framed, "\x1b[200~", 6);
    /* No ESC inside the paste: pasted "\x1b[201~" would end bracketed paste
     * early and the rest would run as typed keystrokes (xterm and most
     * terminals strip it the same way). */
    size_t kept = 0;
    for (size_t i = 0; i < length; i++)
        if (text[i] != 0x1b) framed[6 + kept++] = text[i];
    memcpy(framed + 6 + kept, "\x1b[201~", 6);
    // One write keeps both markers and contents atomic in the iOS input queue.
    const BerrryHost *host = berrry_engine_host();
    int accepted = host->term_paste ? host->term_paste(t, framed, kept + 12)
                                    : term_write_bytes(t, framed, kept + 12);
    free(framed); JS_FreeCString(ctx, text);
    t->scroll_offset = 0;
    return JS_NewBool(ctx, accepted);
}

JSValue js_env_term_key(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 1);
    const char *name = JS_ToCString(ctx, argv[0]);
    if (name) {
        term_send_key(t, name);
        JS_FreeCString(ctx, name);
    }
    return JS_UNDEFINED;
}

JSValue js_env_term_ctrl(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 1);
    const char *name = JS_ToCString(ctx, argv[0]);
    if (name && name[0]) {
        term_send_ctrl(t, name[0]);
    }
    if (name) JS_FreeCString(ctx, name);
    return JS_UNDEFINED;
}

JSValue js_env_term_alive(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 0);
    return JS_NewBool(ctx, term_alive(t));
}

JSValue js_env_term_kill(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 0);
    term_destroy(t);
    return JS_UNDEFINED;
}

JSValue js_env_term_scroll(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 1);
    int32_t lines = 0;
    JS_ToInt32(ctx, &lines, argv[0]);
    if (lines > 0) term_scroll_up(t, lines);
    else if (lines < 0) term_scroll_down(t, -lines);
    return JS_UNDEFINED;
}

JSValue js_env_term_resize(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) return JS_UNDEFINED;
    int32_t cols = 0;
    int32_t rows = 0;
    JS_ToInt32(ctx, &cols, argv[0]);
    JS_ToInt32(ctx, &rows, argv[1]);
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 2);
    term_resize(t, cols, rows);
    return JS_UNDEFINED;
}

/* Box drawing and block elements go out as ASCII stand-ins only when the
 * mono face and its fallback chain cannot draw them (Kindle's stock mono
 * fonts, a fonts dir without Hack). With a face that has them (Hack on
 * Android and bare metal) Claude Code's frames and logo draw as themselves. */
static uint32_t term_display_codepoint(const TtfFont *mono, uint32_t cp) {
    if (cp >= 0x2500 && cp <= 0x259f && mono && mono->loaded &&
        ttf_face_for((TtfFont *)mono, (int)cp))
        return cp;
    if (cp >= 0x2500 && cp <= 0x257f) {
        switch (cp) {
            case 0x2500: case 0x2501: case 0x2550:
                return '-';
            case 0x2502: case 0x2503: case 0x2551:
                return '|';
            default:
                return '+';
        }
    }
    if (cp >= 0x2580 && cp <= 0x259f) return '#';
    return cp ? cp : ' ';
}

static int term_append_utf8(const TtfFont *mono, char *buf, int pos, size_t cap, uint32_t cp) {
    cp = term_display_codepoint(mono, cp);
    if (cp < 0x80) {
        if ((size_t)pos + 1 >= cap) return pos;
        buf[pos++] = (char)cp;
    } else if (cp < 0x800) {
        if ((size_t)pos + 2 >= cap) return pos;
        buf[pos++] = (char)(0xc0 | (cp >> 6));
        buf[pos++] = (char)(0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
        if ((size_t)pos + 3 >= cap) return pos;
        buf[pos++] = (char)(0xe0 | (cp >> 12));
        buf[pos++] = (char)(0x80 | ((cp >> 6) & 0x3f));
        buf[pos++] = (char)(0x80 | (cp & 0x3f));
    } else {
        if ((size_t)pos + 4 >= cap) return pos;
        buf[pos++] = (char)(0xf0 | (cp >> 18));
        buf[pos++] = (char)(0x80 | ((cp >> 12) & 0x3f));
        buf[pos++] = (char)(0x80 | ((cp >> 6) & 0x3f));
        buf[pos++] = (char)(0x80 | (cp & 0x3f));
    }
    return pos;
}

static JSValue term_line_to_js(JSContext *ctx, const TermCell row[TERM_MAX_COLS], int cols, int copy_text) {
    Runner *r = (Runner *)JS_GetContextOpaque(ctx);
    const TtfFont *mono = r ? &r->mono_font : NULL;
    char line[TERM_MAX_COLS * 4 + 1];
    int pos = 0;
    int last_non_space = 0;
    for (int c = 0; c < cols; c++) {
        if (copy_text && (row[c].flags & CELL_CONTINUATION)) continue;
        uint32_t cp = row[c].ch ? row[c].ch : ' ';
        int next = term_append_utf8(mono, line, pos, sizeof(line), cp);
        if (next == pos) break;
        pos = next;
        if (cp != ' ') last_non_space = pos;
    }
    if (copy_text == 2) last_non_space = pos; // Spaces at a soft wrap belong to the logical line.
    line[last_non_space] = '\0';
    return JS_NewStringLen(ctx, line, (size_t)last_non_space);
}

/* Plain-text snapshot of retained primary history plus live rows. Alternate
 * screens copy only their own rows. Only explicit row breaks are preserved. */
static JSValue term_text_to_js(JSContext *ctx, BerrryTerminal *t) {
    int history = t->using_alt_screen ? 0 : (t->history_count < TERM_HISTORY_ROWS ? t->history_count : TERM_HISTORY_ROWS);
    size_t capacity = (size_t)(history + t->rows) * (TERM_MAX_COLS * 4 + 1) + 1;
    char *text = malloc(capacity);
    if (!text) return JS_ThrowOutOfMemory(ctx);
    size_t used = 0;
    for (int r = 0; r < history + t->rows; r++) {
        const TermCell *row = r < history ? t->history[(t->history_count - history + r) % TERM_HISTORY_ROWS] : t->cells[r - history];
        int slot = (t->history_count - history + r) % TERM_HISTORY_ROWS;
        int wrapped = r < history ? t->history_wrapped[slot] : t->row_wrapped[r - history];
        int cols = r < history ? t->history_cols[slot] : t->cols;
        if (wrapped && wrapped < cols) cols = wrapped;
        JSValue line = term_line_to_js(ctx, row, cols, wrapped ? 2 : 1);
        size_t length = 0;
        const char *bytes = JS_ToCStringLen(ctx, &length, line);
        if (!bytes) { JS_FreeValue(ctx, line); free(text); return JS_EXCEPTION; }
        memcpy(text + used, bytes, length); used += length;
        if (!wrapped) text[used++] = '\n';
        JS_FreeCString(ctx, bytes); JS_FreeValue(ctx, line);
    }
    while (used && text[used - 1] == '\n') used--;
    JSValue result = JS_NewStringLen(ctx, text, used);
    free(text);
    return result;
}

JSValue js_env_term_get_lines(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 0);
    term_read_pending(t);

    JSValue lines = JS_NewArray(ctx);
    JSValue attrs = JS_NewArray(ctx);
    int scroll = t->scroll_offset;
    int history_available = t->history_count < TERM_HISTORY_ROWS ? t->history_count : TERM_HISTORY_ROWS;
    if (scroll > history_available) scroll = history_available;

    for (int r = 0; r < t->rows; r++) {
        const TermCell *row = NULL;
        if (scroll > 0 && r < scroll) {
            int logical = t->history_count - scroll + r;
            if (logical >= 0) {
                row = t->history[logical % TERM_HISTORY_ROWS];
            }
        } else {
            int live_row = r - scroll;
            if (live_row >= 0 && live_row < t->rows) {
                row = t->cells[live_row];
            }
        }
        TermCell blank[TERM_MAX_COLS];
        if (!row) {
            for (int c = 0; c < TERM_MAX_COLS; c++) {
                blank[c].ch = ' ';
                blank[c].attr = 0;
                blank[c].flags = 0;
            }
            row = blank;
        }
        JS_SetPropertyUint32(ctx, lines, (uint32_t)r, term_line_to_js(ctx, row, t->cols, 0));
        int has_attrs = 0;
        for (int c = 0; c < t->cols; c++) {
            if (row[c].attr) {
                has_attrs = 1;
                break;
            }
        }
        if (has_attrs) {
            JSValue row_attrs = JS_NewArray(ctx);
            for (int c = 0; c < t->cols; c++) {
                JS_SetPropertyUint32(ctx, row_attrs, (uint32_t)c, JS_NewInt32(ctx, row[c].attr));
            }
            JS_SetPropertyUint32(ctx, attrs, (uint32_t)r, row_attrs);
        } else {
            JS_SetPropertyUint32(ctx, attrs, (uint32_t)r, JS_NULL);
        }
    }

    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "lines", lines);
    JS_SetPropertyStr(ctx, obj, "attrs", attrs);
    JS_SetPropertyStr(ctx, obj, "cursorRow", JS_NewInt32(ctx, scroll == 0 ? t->cursor_row : -1));
    JS_SetPropertyStr(ctx, obj, "cursorCol", JS_NewInt32(ctx, t->cursor_col));
    JS_SetPropertyStr(ctx, obj, "cursorVisible", JS_NewBool(ctx, t->cursor_visible));
    JS_SetPropertyStr(ctx, obj, "rows", JS_NewInt32(ctx, t->rows));
    JS_SetPropertyStr(ctx, obj, "cols", JS_NewInt32(ctx, t->cols));
    JS_SetPropertyStr(ctx, obj, "scrolled", JS_NewBool(ctx, scroll > 0));
    /* A full-screen app (alternate screen) has no scrollback: the terminal
     * hands a vertical swipe to it instead (wheel events when it asked for
     * mouse reports, else Shift+Up/Down). */
    JS_SetPropertyStr(ctx, obj, "altScreen", JS_NewBool(ctx, t->using_alt_screen));
    JS_SetPropertyStr(ctx, obj, "mouse", JS_NewInt32(ctx, t->mouse_mode));
    JS_SetPropertyStr(ctx, obj, "mouseSgr", JS_NewBool(ctx, t->mouse_sgr));
    if (argc > 1 && JS_ToBool(ctx, argv[1])) JS_SetPropertyStr(ctx, obj, "text", term_text_to_js(ctx, t));
    return obj;
}

JSValue js_env_term_consume_open_url(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 0);
    term_read_pending(t);
    if (!t->pending_open_url[0]) return JS_UNDEFINED;
    JSValue out = JS_NewString(ctx, t->pending_open_url);
    t->pending_open_url[0] = '\0';
    return out;
}

/* env.termConsumeNotify(tab) -> the OSC 9 / 777 message that last rang the
 * bell (once), or undefined. */
JSValue js_env_term_consume_notify(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 0);
    term_read_pending(t);
    if (!t->pending_notify[0]) return JS_UNDEFINED;
    JSValue out = JS_NewString(ctx, t->pending_notify);
    t->pending_notify[0] = '\0';
    return out;
}

JSValue js_env_term_consume_bell(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    BerrryTerminal *t = term_from_args(ctx, argc, argv, 0);
    term_read_pending(t);
    int out = t->bell_pending;
    t->bell_pending = 0;
    return JS_NewBool(ctx, out);
}
