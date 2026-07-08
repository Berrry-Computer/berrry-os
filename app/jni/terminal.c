#include "terminal.h"
#include "paths.h"

#include <stdio.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <inttypes.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <signal.h>
#include <sys/wait.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <termios.h>
#include <time.h>
#include <pty.h>
#include <android/log.h>

/* Escape sequence logger — writes all sequences to file for analysis */
static FILE* esc_log = NULL;
static FILE* session_log = NULL;

static void esc_log_open(void) {
    if (!esc_log) {
        esc_log = fopen(VIBE_ROOT "/esc_log.txt", "w");
        if (esc_log) setbuf(esc_log, NULL); /* unbuffered */
    }
}

static uint64_t session_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000ULL);
}

static void session_log_open(void) {
    if (!session_log) {
        session_log = fopen(VIBE_ROOT "/pty_session.log", "w");
        if (session_log) setbuf(session_log, NULL);
    }
}

static void session_log_hex_line(char kind, const unsigned char* buf, size_t len) {
    if (!session_log || !buf) return;
    fprintf(session_log, "%c %" PRIu64 " ", kind, session_now_ms());
    for (size_t i = 0; i < len; i++) fprintf(session_log, "%02x", buf[i]);
    fputc('\n', session_log);
}

static void session_log_resize(int cols, int rows) {
    if (!session_log) return;
    fprintf(session_log, "Z %" PRIu64 " %d %d\n", session_now_ms(), cols, rows);
}

static void session_log_start(Terminal* term) {
    if (!session_log || !term) return;
    fprintf(session_log, "S %" PRIu64 " cols=%d rows=%d\n", session_now_ms(), term->cols, term->rows);
}

static void esc_log_write(const char* fmt, ...) {
    if (!esc_log) return;
    va_list ap;
    va_start(ap, fmt);
    vfprintf(esc_log, fmt, ap);
    va_end(ap);
}

static void handle_osc(Terminal* term) {
    const char* prefix = "9;9;open-url=";
    size_t prefix_len = strlen(prefix);

    if (!term) return;
    term->osc_buf[term->osc_len] = '\0';
    esc_log_write("OSC data %s\n", term->osc_buf);

    if (strncmp(term->osc_buf, prefix, prefix_len) == 0) {
        snprintf(term->pending_open_url, sizeof(term->pending_open_url), "%s",
                 term->osc_buf + prefix_len);
        __android_log_print(ANDROID_LOG_INFO, "VibeTerm", "Queued open-url event: %s", term->pending_open_url);
        esc_log_write("OSC open-url queued %s\n", term->pending_open_url);
    }
}

static void esc_log_bytes(const char* prefix, const unsigned char* buf, size_t len) {
    if (!esc_log || !buf || !len) return;
    fprintf(esc_log, "%s", prefix);
    for (size_t i = 0; i < len; i++) {
        unsigned char ch = buf[i];
        switch (ch) {
            case '\x1b': fputs("<ESC>", esc_log); break;
            case '\n': fputs("<LF>", esc_log); break;
            case '\r': fputs("<CR>", esc_log); break;
            case '\t': fputs("<TAB>", esc_log); break;
            case '\b': fputs("<BS>", esc_log); break;
            case '\a': fputs("<BEL>", esc_log); break;
            default:
                if (ch >= 32 && ch < 127) fputc(ch, esc_log);
                else fprintf(esc_log, "<%02X>", ch);
                break;
        }
    }
    fputc('\n', esc_log);
}

#define TAG "VibeTerm"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

static void scroll_region_up(Terminal* term, int top, int bottom, int count);

/* ---- helpers ---- */

static void clear_row(Terminal* term, TermCell* row) {
    for (int c = 0; c < term->cols; c++) {
        row[c].ch = ' ';
        row[c].attr = 0;
        row[c].flags = 0;
        row[c].dirty = 1;
    }
}

static void clear_row_at(Terminal* term, int row_index, TermCell* row) {
    clear_row(term, row);
    if (row_index >= 0 && row_index < term->rows) {
        term->row_wrapped[row_index] = 0;
    }
}

static void clear_screen(Terminal* term) {
    for (int r = 0; r < term->rows; r++) {
        clear_row(term, term->cells[r]);
    }
    term->full_dirty = 1;
}

static int clamp_int(int value, int min_value, int max_value) {
    if (value < min_value) return min_value;
    if (value > max_value) return max_value;
    return value;
}

static void init_sane_termios(struct termios* tio) {
    memset(tio, 0, sizeof(*tio));
    tio->c_iflag = BRKINT | ICRNL | IXON;
    tio->c_oflag = OPOST | ONLCR;
    tio->c_cflag = CS8 | CREAD;
    tio->c_lflag = ISIG | ICANON | ECHO | ECHOE | ECHOK | IEXTEN;
#ifdef ECHOCTL
    tio->c_lflag |= ECHOCTL;
#endif
#ifdef ECHOKE
    tio->c_lflag |= ECHOKE;
#endif

    for (int i = 0; i < NCCS; i++) tio->c_cc[i] = _POSIX_VDISABLE;
    tio->c_cc[VINTR] = 3;     /* ^C */
    tio->c_cc[VQUIT] = 28;    /* ^\ */
    tio->c_cc[VERASE] = 127;  /* DEL */
    tio->c_cc[VKILL] = 21;    /* ^U */
    tio->c_cc[VEOF] = 4;      /* ^D */
    tio->c_cc[VMIN] = 1;
    tio->c_cc[VTIME] = 0;
#ifdef VSUSP
    tio->c_cc[VSUSP] = 26;    /* ^Z */
#endif
#ifdef VSTART
    tio->c_cc[VSTART] = 17;   /* ^Q */
#endif
#ifdef VSTOP
    tio->c_cc[VSTOP] = 19;    /* ^S */
#endif
#ifdef VREPRINT
    tio->c_cc[VREPRINT] = 18; /* ^R */
#endif
#ifdef VWERASE
    tio->c_cc[VWERASE] = 23;  /* ^W */
#endif
    cfsetispeed(tio, B38400);
    cfsetospeed(tio, B38400);
}

static int cursor_row_min(const Terminal* term) {
    return term->origin_mode ? term->scroll_top : 0;
}

static int cursor_row_max(const Terminal* term) {
    return term->origin_mode ? term->scroll_bottom : term->rows - 1;
}

static void set_cursor_position(Terminal* term, int row, int col) {
    term->cursor_row = clamp_int(row, cursor_row_min(term), cursor_row_max(term));
    term->cursor_col = clamp_int(col, 0, term->cols - 1);
}

static void reset_terminal_state(Terminal* term) {
    term->cursor_row = 0;
    term->cursor_col = 0;
    term->dec_saved_row = 0;
    term->dec_saved_col = 0;
    term->dec_saved_wrap_pending = 0;
    term->csi_saved_row = 0;
    term->csi_saved_col = 0;
    term->csi_saved_wrap_pending = 0;
    term->scroll_top = 0;
    term->scroll_bottom = term->rows - 1;
    term->cursor_visible = 1;
    term->cursor_key_mode = 0;
    term->auto_wrap = 1;
    term->origin_mode = 0;
    term->insert_mode = 0;
    term->keypad_application_mode = 0;
    term->mouse_tracking_mode = 0;
    term->mouse_sgr_mode = 0;
    term->focus_reporting_mode = 0;
    term->bracketed_paste_mode = 0;
    term->keyboard_protocol_mode = 0;
    term->wrap_pending = 0;
    term->last_printed_ch = ' ';
    term->last_printed_attr = 0;
    term->osc_len = 0;
    term->pending_open_url[0] = '\0';
    memset(term->row_wrapped, 0, sizeof(term->row_wrapped));
    memset(term->alt_row_wrapped, 0, sizeof(term->alt_row_wrapped));
}

static int is_combining_mark(uint32_t cp) {
    return
        (cp >= 0x0300 && cp <= 0x036F) ||
        (cp >= 0x1AB0 && cp <= 0x1AFF) ||
        (cp >= 0x1DC0 && cp <= 0x1DFF) ||
        (cp >= 0x20D0 && cp <= 0x20FF) ||
        (cp >= 0xFE20 && cp <= 0xFE2F) ||
        (cp >= 0xFE00 && cp <= 0xFE0F);
}

static int is_wide_codepoint(uint32_t cp) {
    return
        (cp >= 0x1100 && cp <= 0x115F) ||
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

static int cell_width(uint32_t cp) {
    if (cp == 0 || cp == '\0') return 1;
    if (cp < 32) return 0;
    if (is_combining_mark(cp)) return 0;
    if (is_wide_codepoint(cp)) return 2;
    return 1;
}

static void mark_cell_blank(Terminal* term, int row, int col) {
    if (row < 0 || row >= term->rows || col < 0 || col >= term->cols) return;
    term->cells[row][col].ch = ' ';
    term->cells[row][col].attr = 0;
    term->cells[row][col].flags = 0;
    term->cells[row][col].dirty = 1;
}

static void normalize_overwritten_cell(Terminal* term, int row, int col) {
    if (row < 0 || row >= term->rows || col < 0 || col >= term->cols) return;
    if (term->cells[row][col].flags & CELL_CONTINUATION) {
        mark_cell_blank(term, row, col - 1);
        mark_cell_blank(term, row, col);
    } else if (col + 1 < term->cols && (term->cells[row][col + 1].flags & CELL_CONTINUATION)) {
        mark_cell_blank(term, row, col);
        mark_cell_blank(term, row, col + 1);
    }
}

static void advance_to_next_line(Terminal* term) {
    term->cursor_col = 0;
    term->wrap_pending = 0;
    term->cursor_row++;
    if (term->cursor_row > term->scroll_bottom) {
        term->cursor_row = term->scroll_bottom;
        scroll_region_up(term, term->scroll_top, term->scroll_bottom, 1);
    }
}

static void snapshot_sync_screen(Terminal* term) {
    memcpy(term->sync_cells, term->cells, sizeof(term->cells));
    term->sync_cursor_row = term->cursor_row;
    term->sync_cursor_col = term->cursor_col;
    term->sync_cursor_visible = term->cursor_visible;
    term->sync_using_alt_screen = term->using_alt_screen;
}

static void enter_alt_screen(Terminal* term, int mode) {
    if (term->using_alt_screen) {
        LOGI("ALT enter ignored: already active (mode=%d)", mode);
        esc_log_write("ALT enter ignored mode=%d cursor=(%d,%d)\n", mode, term->cursor_row, term->cursor_col);
        return;
    }
    term->alt_cursor_row = term->cursor_row;
    term->alt_cursor_col = term->cursor_col;
    memcpy(term->alt_cells, term->cells, sizeof(term->cells));
    memcpy(term->alt_row_wrapped, term->row_wrapped, sizeof(term->row_wrapped));
    clear_screen(term);
    memset(term->row_wrapped, 0, sizeof(term->row_wrapped));
    term->using_alt_screen = 1;
    LOGI("ALT enter mode=%d save_cursor=(%d,%d)", mode, term->alt_cursor_row, term->alt_cursor_col);
    esc_log_write("ALT enter mode=%d save_cursor=(%d,%d)\n", mode, term->alt_cursor_row, term->alt_cursor_col);
}

static void leave_alt_screen(Terminal* term, int mode) {
    if (!term->using_alt_screen) {
        LOGI("ALT leave ignored: not active (mode=%d)", mode);
        esc_log_write("ALT leave ignored mode=%d cursor=(%d,%d)\n", mode, term->cursor_row, term->cursor_col);
        return;
    }
    memcpy(term->cells, term->alt_cells, sizeof(term->cells));
    memcpy(term->row_wrapped, term->alt_row_wrapped, sizeof(term->row_wrapped));
    term->cursor_row = term->alt_cursor_row;
    term->cursor_col = term->alt_cursor_col;
    term->using_alt_screen = 0;
    term->full_dirty = 1;
    LOGI("ALT leave mode=%d restore_cursor=(%d,%d)", mode, term->cursor_row, term->cursor_col);
    esc_log_write("ALT leave mode=%d restore_cursor=(%d,%d)\n", mode, term->cursor_row, term->cursor_col);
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
                term->row_wrapped[r] = term->row_wrapped[r + count];
                for (int c = 0; c < term->cols; c++) term->cells[r][c].dirty = 1;
            }
        }
        /* Clear the bottom lines */
    }
    for (int r = bottom - count + 1; r <= bottom; r++) {
        if (r >= 0 && r < term->rows) clear_row_at(term, r, term->cells[r]);
    }
    term->full_dirty = 1;
}

static void scroll_region_down(Terminal* term, int top, int bottom, int count) {
    for (int r = bottom; r >= top + count; r--) {
        memcpy(term->cells[r], term->cells[r - count], sizeof(TermCell) * term->cols);
        term->row_wrapped[r] = term->row_wrapped[r - count];
        for (int c = 0; c < term->cols; c++) term->cells[r][c].dirty = 1;
    }
    for (int r = top; r < top + count && r <= bottom; r++) {
        clear_row_at(term, r, term->cells[r]);
    }
    term->full_dirty = 1;
}

static void blank_cells(Terminal* term, int row, int start_col, int end_col) {
    if (row < 0 || row >= term->rows) return;
    if (start_col < 0) start_col = 0;
    if (end_col >= term->cols) end_col = term->cols - 1;
    for (int c = start_col; c <= end_col; c++) {
        mark_cell_blank(term, row, c);
    }
}

static void put_char(Terminal* term, uint32_t ch) {
    int width = cell_width(ch);

    if (width == 0) {
        if (term->cursor_row >= 0 && term->cursor_row < term->rows &&
            term->cursor_col > 0 && term->cursor_col - 1 < term->cols) {
            term->cells[term->cursor_row][term->cursor_col - 1].dirty = 1;
        }
        return;
    }

    if (term->wrap_pending && term->auto_wrap) {
        advance_to_next_line(term);
    }

    if (width == 2 && term->cursor_col == term->cols - 1 && term->auto_wrap) {
        advance_to_next_line(term);
    }

    if (term->cursor_col >= term->cols) {
        if (term->auto_wrap) {
            advance_to_next_line(term);
        } else {
            term->cursor_col = term->cols - 1;
            term->wrap_pending = 0;
        }
    }

    int r = term->cursor_row;
    int c = term->cursor_col;
    if (r >= 0 && r < term->rows && c >= 0 && c < term->cols) {
        if (term->insert_mode && term->cursor_col < term->cols - 1) {
            for (int i = term->cols - 1; i > term->cursor_col; i--) {
                term->cells[r][i] = term->cells[r][i - 1];
                term->cells[r][i].dirty = 1;
            }
        }
        normalize_overwritten_cell(term, r, c);
        term->cells[r][c].ch = ch;
        term->cells[r][c].attr = term->current_attr;
        term->cells[r][c].flags = 0;
        term->cells[r][c].dirty = 1;
        term->last_printed_ch = ch;
        term->last_printed_attr = term->current_attr;
        if (width == 2 && c + 1 < term->cols) {
            term->cells[r][c + 1].ch = ' ';
            term->cells[r][c + 1].attr = term->current_attr;
            term->cells[r][c + 1].flags = CELL_CONTINUATION;
            term->cells[r][c + 1].dirty = 1;
        }
    }
    if (width == 2) {
        if (c + 1 >= term->cols - 1) {
            term->cursor_col = term->cols - 1;
            term->wrap_pending = 1;
            term->row_wrapped[r] = 1;
        } else {
            term->cursor_col += 2;
            term->wrap_pending = 0;
        }
    } else if (c >= term->cols - 1) {
        term->cursor_col = term->cols - 1;
        term->wrap_pending = 1;
        term->row_wrapped[r] = 1;
    } else {
        term->cursor_col++;
        term->wrap_pending = 0;
    }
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

    /* Track private CSI prefixes so we don't misparse them as normal CSI. */
    char private_prefix = '\0';
    char* buf = term->csi_buf;
    int len = term->csi_len;
    if (len > 0 && (buf[0] == '?' || buf[0] == '<' || buf[0] == '>' || buf[0] == '=')) {
        private_prefix = buf[0];
        buf++;
        len--;
    }

    parse_csi_params(buf, len, params, &nparam);

    int n = (nparam > 0 && params[0] > 0) ? params[0] : 1;
    int m = (nparam > 1 && params[1] > 0) ? params[1] : 1;

    if (private_prefix == '?') {
        /* DEC private modes */
        switch (final_ch) {
            case 'h': /* DECSET */
                for (int i = 0; i < nparam; i++) {
                    switch (params[i]) {
                        case 1: /* DECCKM — cursor key mode: arrows send ESC O x vs ESC [ x */
                            term->cursor_key_mode = 1;
                            break;
                        case 6:
                            term->origin_mode = 1;
                            set_cursor_position(term, term->scroll_top, 0);
                            break;
                        case 7: term->auto_wrap = 1; break;
                        case 25: term->cursor_visible = 1; break;
                        case 1000:
                        case 1002:
                        case 1003:
                            term->mouse_tracking_mode = params[i];
                            break;
                        case 1004:
                            term->focus_reporting_mode = 1;
                            break;
                        case 1006:
                            term->mouse_sgr_mode = 1;
                            break;
                        case 1048:
                            term->dec_saved_row = term->cursor_row;
                            term->dec_saved_col = term->cursor_col;
                            term->dec_saved_wrap_pending = term->wrap_pending;
                            break;
                        case 2026:
                            if (!term->sync_output_mode) {
                                snapshot_sync_screen(term);
                                term->sync_output_mode = 1;
                            }
                            break;
                        case 2004:
                            term->bracketed_paste_mode = 1;
                            break;
                        case 2031:
                            term->keyboard_protocol_mode = 1;
                            break;
                        case 1049: /* Alt screen + save cursor */
                        case 47:
                        case 1047:
                            enter_alt_screen(term, params[i]);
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
                        case 1:
                            term->cursor_key_mode = 0;
                            break;
                        case 6:
                            term->origin_mode = 0;
                            set_cursor_position(term, 0, 0);
                            break;
                        case 7: term->auto_wrap = 0; break;
                        case 25: term->cursor_visible = 0; break;
                        case 1000:
                        case 1002:
                        case 1003:
                            if (term->mouse_tracking_mode == params[i]) term->mouse_tracking_mode = 0;
                            break;
                        case 1004:
                            term->focus_reporting_mode = 0;
                            break;
                        case 1006:
                            term->mouse_sgr_mode = 0;
                            break;
                        case 1048:
                            set_cursor_position(term, term->dec_saved_row, term->dec_saved_col);
                            term->wrap_pending = term->dec_saved_wrap_pending;
                            break;
                        case 2026:
                            term->sync_output_mode = 0;
                            term->full_dirty = 1;
                            break;
                        case 2004:
                            term->bracketed_paste_mode = 0;
                            break;
                        case 2031:
                            term->keyboard_protocol_mode = 0;
                            break;
                        case 1049:
                        case 47:
                        case 1047:
                            leave_alt_screen(term, params[i]);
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

    if (private_prefix == '>') {
        switch (final_ch) {
            case 'm': /* XTMODKEYS - modify keyboard encoding modes */
                for (int i = 0; i < nparam; i += 2) {
                    if (params[i] == 4 || params[i] == 7) {
                        term->keyboard_protocol_mode = (i + 1 < nparam) ? params[i + 1] : 0;
                    }
                }
                break;
            case 'u': /* XTQMODKEYS - query keyboard encoding modes. Report disabled. */
                if (term->master_fd >= 0 && nparam > 0) {
                    char reply[32];
                    int len_reply = snprintf(reply, sizeof(reply), "\x1b[>%d;0u", params[0]);
                    write(term->master_fd, reply, len_reply);
                }
                break;
            default:
                LOGI("CSI private prefix '%c' ignored: %.*s%c", private_prefix, term->csi_len, term->csi_buf, final_ch);
                esc_log_write("CSI private '%c' %.*s%c\n", private_prefix, term->csi_len, term->csi_buf, final_ch);
                break;
        }
        return;
    }

    if (private_prefix) {
        LOGI("CSI private prefix '%c' ignored: %.*s%c", private_prefix, term->csi_len, term->csi_buf, final_ch);
        esc_log_write("CSI private '%c' %.*s%c\n", private_prefix, term->csi_len, term->csi_buf, final_ch);
        return;
    }

    LOGI("CSI: %.*s%c", term->csi_len, term->csi_buf, final_ch);
    esc_log_write("CSI %.*s%c\n", term->csi_len, term->csi_buf, final_ch);

    switch (final_ch) {
        case 'A': /* CUU — cursor up */
            term->cursor_row = clamp_int(term->cursor_row - n, cursor_row_min(term), cursor_row_max(term));
            term->wrap_pending = 0;
            break;
        case 'B': /* CUD — cursor down */
            term->cursor_row = clamp_int(term->cursor_row + n, cursor_row_min(term), cursor_row_max(term));
            term->wrap_pending = 0;
            break;
        case 'C': /* CUF — cursor forward */
            term->cursor_col += n;
            if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
            term->wrap_pending = 0;
            break;
        case 'D': /* CUB — cursor backward */
            term->cursor_col -= n;
            if (term->cursor_col < 0) term->cursor_col = 0;
            term->wrap_pending = 0;
            break;
        case 'E': /* CNL — cursor next line */
            term->cursor_row = clamp_int(term->cursor_row + n, cursor_row_min(term), cursor_row_max(term));
            term->cursor_col = 0;
            term->wrap_pending = 0;
            break;
        case 'F': /* CPL — cursor previous line */
            term->cursor_row = clamp_int(term->cursor_row - n, cursor_row_min(term), cursor_row_max(term));
            term->cursor_col = 0;
            term->wrap_pending = 0;
            break;
        case 'G': /* CHA — cursor horizontal absolute */
        case '`': /* HPA - horizontal position absolute */
            term->cursor_col = n - 1;
            if (term->cursor_col < 0) term->cursor_col = 0;
            if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
            term->wrap_pending = 0;
            break;
        case 'H': /* CUP — cursor position */
        case 'f':
            {
                int row_base = term->origin_mode ? term->scroll_top : 0;
                int row = row_base + ((nparam > 0 ? params[0] : 1) - 1);
                int col = (nparam > 1 ? params[1] : 1) - 1;
                set_cursor_position(term, row, col);
                term->wrap_pending = 0;
            }
            break;
        case 'J': /* ED — erase in display */
            switch (nparam > 0 ? params[0] : 0) {
                case 0: /* cursor to end */
                    blank_cells(term, term->cursor_row, term->cursor_col, term->cols - 1);
                    for (int r = term->cursor_row + 1; r < term->rows; r++) clear_row_at(term, r, term->cells[r]);
                    break;
                case 1: /* start to cursor */
                    for (int r = 0; r < term->cursor_row; r++) clear_row_at(term, r, term->cells[r]);
                    blank_cells(term, term->cursor_row, 0, term->cursor_col);
                    break;
                case 2: /* whole screen */
                case 3:
                    clear_screen(term);
                    memset(term->row_wrapped, 0, sizeof(term->row_wrapped));
                    break;
            }
            term->full_dirty = 1;
            break;
        case 'K': /* EL — erase in line */
            switch (nparam > 0 ? params[0] : 0) {
                case 0: /* cursor to end of line */
                    blank_cells(term, term->cursor_row, term->cursor_col, term->cols - 1);
                    break;
                case 1: /* start to cursor */
                    blank_cells(term, term->cursor_row, 0, term->cursor_col);
                    break;
                case 2: /* whole line */
                    clear_row(term, term->cells[term->cursor_row]);
                    term->row_wrapped[term->cursor_row] = 0;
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
                mark_cell_blank(term, term->cursor_row, c);
            }
            break;
        case '@': /* ICH — insert characters */
            for (int c = term->cols - 1; c >= term->cursor_col + n; c--) {
                term->cells[term->cursor_row][c] = term->cells[term->cursor_row][c - n];
                term->cells[term->cursor_row][c].dirty = 1;
            }
            for (int c = term->cursor_col; c < term->cursor_col + n && c < term->cols; c++) {
                mark_cell_blank(term, term->cursor_row, c);
            }
            break;
        case 'S': /* SU — scroll up */
            scroll_region_up(term, term->scroll_top, term->scroll_bottom, n);
            break;
        case 'T': /* SD — scroll down */
            scroll_region_down(term, term->scroll_top, term->scroll_bottom, n);
            break;
        case 'I': /* CHT — cursor forward tabulation */
            term->cursor_col = ((term->cursor_col / 8) + n) * 8;
            if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
            term->wrap_pending = 0;
            break;
        case 'Z': /* CBT — cursor backward tabulation */
            term->cursor_col = ((term->cursor_col / 8) - n) * 8;
            if (term->cursor_col < 0) term->cursor_col = 0;
            term->wrap_pending = 0;
            break;
        case 'X': /* ECH — erase characters */
            for (int c = term->cursor_col; c < term->cursor_col + n && c < term->cols; c++) {
                mark_cell_blank(term, term->cursor_row, c);
            }
            break;
        case 'a': /* HPR — horizontal position relative */
            term->cursor_col += n;
            if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
            term->wrap_pending = 0;
            break;
        case 'b': /* REP — repeat preceding printable character */
            {
                uint8_t saved_attr = term->current_attr;
                term->current_attr = term->last_printed_attr;
                for (int i = 0; i < n; i++) put_char(term, term->last_printed_ch ? term->last_printed_ch : ' ');
                term->current_attr = saved_attr;
            }
            break;
        case 'd': /* VPA — vertical position absolute */
            set_cursor_position(term, (term->origin_mode ? term->scroll_top : 0) + n - 1, term->cursor_col);
            term->wrap_pending = 0;
            break;
        case 'e': /* VPR — vertical position relative */
            term->cursor_row = clamp_int(term->cursor_row + n, cursor_row_min(term), cursor_row_max(term));
            term->wrap_pending = 0;
            break;
        case 'g': /* TBC — tab clear. We use fixed stops, so ignore. */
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
            set_cursor_position(term, term->origin_mode ? term->scroll_top : 0, 0);
            term->wrap_pending = 0;
            break;
        case 'h': /* SM — set mode */
            for (int i = 0; i < nparam; i++) {
                if (params[i] == 4) term->insert_mode = 1;
            }
            break;
        case 'l': /* RM — reset mode */
            for (int i = 0; i < nparam; i++) {
                if (params[i] == 4) term->insert_mode = 0;
            }
            break;
        case 's': /* SCP — save cursor position */
            LOGI("CSI s: save cursor (%d,%d)", term->cursor_row, term->cursor_col);
            term->csi_saved_row = term->cursor_row;
            term->csi_saved_col = term->cursor_col;
            term->csi_saved_wrap_pending = term->wrap_pending;
            break;
        case 'u': /* RCP — restore cursor position */
            LOGI("CSI u: restore cursor (%d,%d) -> (%d,%d)", term->cursor_row, term->cursor_col, term->csi_saved_row, term->csi_saved_col);
            term->cursor_row = term->csi_saved_row;
            term->cursor_col = term->csi_saved_col;
            if (term->cursor_row >= term->rows) term->cursor_row = term->rows - 1;
            if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
            term->wrap_pending = term->csi_saved_wrap_pending;
            break;
        case 'q': /* DECSCUSR — cursor style */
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
        final_ch == 'I' || final_ch == 'Z' || final_ch == '`' || final_ch == 'a' ||
        final_ch == 'e' || final_ch == 'f' || final_ch == 'd') {
        LOGI("CSI %.*s%c -> cursor=(%d,%d)", term->csi_len, term->csi_buf, final_ch, term->cursor_row, term->cursor_col);
    }
}

/* ---- byte parser ---- */

static void parse_byte(Terminal* term, unsigned char ch) {
    switch (term->parse_state) {
        case PS_NORMAL:
            if (ch == '\x1b') {
                term->parse_state = PS_ESC;
            } else if (term->utf8_remain == 0 && ch == 0x9b) {
                term->parse_state = PS_CSI;
                term->csi_len = 0;
            } else if (term->utf8_remain == 0 && ch == 0x9d) {
                term->parse_state = PS_OSC;
                term->osc_len = 0;
            } else if (term->utf8_remain == 0 && ch == 0x90) {
                esc_log_write("DCS start C1\n");
                term->parse_state = PS_DCS;
            } else if (term->utf8_remain == 0 && ch == 0x9e) {
                esc_log_write("PM start C1\n");
                term->parse_state = PS_PM;
            } else if (term->utf8_remain == 0 && ch == 0x9f) {
                esc_log_write("APC start C1\n");
                term->parse_state = PS_APC;
            } else if (term->utf8_remain == 0 && ch == 0x9c) {
                /* ST outside a control string: ignore. */
            } else if (ch == '\r') {
                esc_log_write("CTL <CR>\n");
                term->cursor_col = 0;
                term->wrap_pending = 0;
            } else if (ch == '\n' || ch == '\x0b' || ch == '\x0c') {
                esc_log_write("CTL <LF>\n");
                term->cursor_row++;
                if (term->cursor_row > term->scroll_bottom) {
                    term->cursor_row = term->scroll_bottom;
                    scroll_region_up(term, term->scroll_top, term->scroll_bottom, 1);
                }
                term->wrap_pending = 0;
            } else if (ch == '\b') {
                esc_log_write("CTL <BS>\n");
                if (term->cursor_col > 0) term->cursor_col--;
                term->wrap_pending = 0;
            } else if (ch == '\t') {
                esc_log_write("CTL <TAB>\n");
                /* Tab to next 8-column stop */
                term->cursor_col = (term->cursor_col + 8) & ~7;
                if (term->cursor_col >= term->cols) term->cursor_col = term->cols - 1;
                term->wrap_pending = 0;
            } else if (ch == '\a') {
                esc_log_write("CTL <BEL>\n");
                term->bell_pending = 1;
            } else if (ch == '\x0e' || ch == '\x0f') {
                esc_log_write("CTL <SHIFT-%02X>\n", ch);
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
                term->osc_len = 0;
            } else if (ch == 'P') {
                esc_log_write("DCS start\n");
                term->parse_state = PS_DCS;
            } else if (ch == '^') {
                esc_log_write("PM start\n");
                term->parse_state = PS_PM;
            } else if (ch == '_') {
                esc_log_write("APC start\n");
                term->parse_state = PS_APC;
            } else if (ch == '7') {
                /* Save cursor */
                term->dec_saved_row = term->cursor_row;
                term->dec_saved_col = term->cursor_col;
                term->dec_saved_wrap_pending = term->wrap_pending;
                term->parse_state = PS_NORMAL;
            } else if (ch == '8') {
                /* Restore cursor */
                term->cursor_row = term->dec_saved_row;
                term->cursor_col = term->dec_saved_col;
                term->wrap_pending = term->dec_saved_wrap_pending;
                term->parse_state = PS_NORMAL;
            } else if (ch == 'M') {
                /* Reverse index — cursor up, scroll if at top */
                if (term->cursor_row <= term->scroll_top) {
                    scroll_region_down(term, term->scroll_top, term->scroll_bottom, 1);
                } else {
                    term->cursor_row--;
                }
                term->wrap_pending = 0;
                term->parse_state = PS_NORMAL;
            } else if (ch == 'D') {
                /* Index — cursor down, scroll if at bottom */
                if (term->cursor_row >= term->scroll_bottom) {
                    scroll_region_up(term, term->scroll_top, term->scroll_bottom, 1);
                } else {
                    term->cursor_row++;
                }
                term->wrap_pending = 0;
                term->parse_state = PS_NORMAL;
            } else if (ch == 'E') {
                /* Next line */
                term->cursor_col = 0;
                if (term->cursor_row >= term->scroll_bottom) {
                    scroll_region_up(term, term->scroll_top, term->scroll_bottom, 1);
                } else {
                    term->cursor_row++;
                }
                term->wrap_pending = 0;
                term->parse_state = PS_NORMAL;
            } else if (ch == 'c') {
                /* RIS — full reset */
                clear_screen(term);
                reset_terminal_state(term);
                term->parse_state = PS_NORMAL;
            } else if (ch == '(' || ch == ')' || ch == '*' || ch == '+') {
                /* Character set designation — skip next byte */
                term->parse_state = PS_CHARSET;
            } else if (ch == '=') {
                /* DECKPAM — keypad application mode, ignore */
                term->keypad_application_mode = 1;
                term->parse_state = PS_NORMAL;
            } else if (ch == '>') {
                /* DECKPNM — keypad numeric mode, ignore */
                term->keypad_application_mode = 0;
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
                handle_osc(term);
                esc_log_write("OSC <BEL>\n");
                term->parse_state = PS_NORMAL;
            } else if (ch == '\x1b') {
                esc_log_write("OSC <ESC>\n");
                term->parse_state = PS_OSC_ESC;
            } else if (term->osc_len < (int)sizeof(term->osc_buf) - 1) {
                term->osc_buf[term->osc_len++] = (char)ch;
            }
            break;

        case PS_OSC_ESC:
            if (ch == '\\') {
                handle_osc(term);
                esc_log_write("OSC <ST>\n");
                term->parse_state = PS_NORMAL;
            } else {
                if (term->osc_len < (int)sizeof(term->osc_buf) - 2) {
                    term->osc_buf[term->osc_len++] = '\x1b';
                    term->osc_buf[term->osc_len++] = (char)ch;
                }
                term->parse_state = PS_OSC;
            }
            break;

        case PS_DCS:
            if (ch == '\x1b') {
                esc_log_write("DCS <ESC>\n");
                term->parse_state = PS_DCS_ESC;
            }
            break;

        case PS_DCS_ESC:
            if (ch == '\\') {
                esc_log_write("DCS <ST>\n");
                term->parse_state = PS_NORMAL;
            } else {
                term->parse_state = PS_DCS;
            }
            break;

        case PS_PM:
            if (ch == '\x1b') {
                esc_log_write("PM <ESC>\n");
                term->parse_state = PS_PM_ESC;
            }
            break;

        case PS_PM_ESC:
            if (ch == '\\') {
                esc_log_write("PM <ST>\n");
                term->parse_state = PS_NORMAL;
            } else {
                term->parse_state = PS_PM;
            }
            break;

        case PS_APC:
            if (ch == '\x1b') {
                esc_log_write("APC <ESC>\n");
                term->parse_state = PS_APC_ESC;
            }
            break;

        case PS_APC_ESC:
            if (ch == '\\') {
                esc_log_write("APC <ST>\n");
                term->parse_state = PS_NORMAL;
            } else {
                term->parse_state = PS_APC;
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
    term->full_dirty = 1;
    reset_terminal_state(term);

    clear_screen(term);

    struct winsize ws = {
        .ws_row = term->rows,
        .ws_col = term->cols,
        .ws_xpixel = term->cols * TERM_CELL_W,
        .ws_ypixel = term->rows * TERM_CELL_H
    };

    int master;
    struct termios tio;
    init_sane_termios(&tio);
    pid_t pid = forkpty(&master, NULL, &tio, &ws);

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

        const char* home_buf = "/sdcard/berry-os";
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

        /* Restore shell wrappers for on-device agents. Keep these in native
           startup so a stale bootstrap cannot strand Terminal without Claude
           or Codex after an APK update. */
        {
            char claude_bin[256];
            char codex_bin[256];
            char open_bin[256];
            char xdg_open_bin[256];
            char termux_open_bin[256];
            char profile_file[512];
            char bashrc_file[512];
            snprintf(claude_bin, sizeof(claude_bin), "%s/bin/claude", prefix);
            snprintf(codex_bin, sizeof(codex_bin), "%s/bin/codex", prefix);
            snprintf(open_bin, sizeof(open_bin), "%s/bin/open", prefix);
            snprintf(xdg_open_bin, sizeof(xdg_open_bin), "%s/bin/xdg-open", prefix);
            snprintf(termux_open_bin, sizeof(termux_open_bin), "%s/bin/termux-open-url", prefix);
            snprintf(profile_file, sizeof(profile_file), "%s/.profile", home_buf);
            snprintf(bashrc_file, sizeof(bashrc_file), "%s/.bashrc", home_buf);

            unlink(claude_bin);
            unlink(codex_bin);
            unlink(open_bin);
            unlink(xdg_open_bin);
            unlink(termux_open_bin);

            FILE* dst = fopen(claude_bin, "w");
            if (dst) {
                fprintf(dst, "#!%s/bin/bash\n", prefix);
                fprintf(dst, "CLAUDE_NODE_DIR=/sdcard/berry-os/vibe/claude-node\n");
                fprintf(dst, "%s/bin/node -r \"$CLAUDE_NODE_DIR/bun-shim.js\" \"$CLAUDE_NODE_DIR/launch.cjs\" \"$@\"\n",
                        prefix);
                fprintf(dst, "status=$?\n");
                fprintf(dst, "[ -t 1 ] && printf '\\r\\n'\n");
                fprintf(dst, "exit \"$status\"\n");
                fclose(dst);
                chmod(claude_bin, 0755);
            }

            dst = fopen(codex_bin, "w");
            if (dst) {
                fprintf(dst, "#!%s/bin/bash\n", prefix);
                fprintf(dst, "exec %s/bin/bash /sdcard/berry-os/vibe/codex/codex \"$@\"\n",
                        prefix);
                fclose(dst);
                chmod(codex_bin, 0755);
            }

            if (access(profile_file, F_OK) != 0) {
                dst = fopen(profile_file, "w");
                if (dst) {
                    fputs("[ -f ~/.bashrc ] && . ~/.bashrc\n", dst);
                    fclose(dst);
                    chmod(profile_file, 0644);
                }
            }

            if (access(bashrc_file, F_OK) != 0) {
                dst = fopen(bashrc_file, "w");
                if (dst) {
                    fprintf(dst, "export PREFIX=%s\n", prefix);
                    fprintf(dst, "export PATH=%s/bin:%s/sbin:/system/bin:$PATH\n", prefix, prefix);
                    fputs("export TERM=xterm-256color\n", dst);
                    fputs("export LANG=en_US.UTF-8\n", dst);
                    fprintf(dst, "export TMPDIR=%s/tmp\n", prefix);
                    fprintf(dst, "export CLAUDE_CODE_TMPDIR=%s/tmp\n", prefix);
                    fprintf(dst, "export LD_LIBRARY_PATH=%s/lib\n", prefix);
                    fprintf(dst, "export OPENSSL_CONF=%s/etc/tls/openssl.cnf\n", prefix);
                    fputs("\n", dst);
                    fputs("if [[ $- == *i* ]]; then\n", dst);
                    fputs("  [ -t 0 ] && stty sane echo 2>/dev/null\n", dst);
                    fputs("  _vibe_prompt() {\n", dst);
                    fputs("    local d=\"${PWD/#$HOME/~}\"\n", dst);
                    fputs("    printf '\\033[0;32m%s\\033[0m \\033[0;97m%s\\033[0m ' \"$d\" \"$\"\n", dst);
                    fputs("  }\n", dst);
                    fputs("  PROMPT_COMMAND=_vibe_prompt\n", dst);
                    fputs("  PS1=\n", dst);
                    fputs("fi\n", dst);
                    fputs("\n", dst);
                    fprintf(dst, "alias ll='ls -la'\n");
                    fprintf(dst, "alias cls='clear'\n");
                    fputs("\n", dst);
                    fprintf(dst, "if [ -f %s/home/.ssh/id_ed25519 ]; then\n", prefix);
                    fprintf(dst, "  export GIT_SSH_COMMAND=\"ssh -i %s/home/.ssh/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=%s/home/.ssh/known_hosts\"\n",
                            prefix, prefix);
                    fputs("fi\n", dst);
                    fputs("\n", dst);
                    fprintf(dst, "CLAUDE_NODE_DIR=/sdcard/berry-os/vibe/claude-node\n");
                    fprintf(dst, "claude() {\n");
                    fprintf(dst, "  %s/bin/claude \"$@\"\n", prefix);
                    fprintf(dst, "  status=$?\n");
                    fprintf(dst, "  [ -t 0 ] && stty sane echo 2>/dev/null\n");
                    fprintf(dst, "  [ -t 1 ] && printf '\\r\\n'\n");
                    fprintf(dst, "  return \"$status\"\n");
                    fprintf(dst, "}\n");
                    fputs("\n", dst);
                    fputs("CODEX_PROXY_PORT=${CODEX_PROXY_PORT:-8891}\n", dst);
                    fputs("if [ -f /sdcard/berry-os/vibe/codex/codex-proxy.js ] && \\\n", dst);
                    fputs("   ! ( exec 3<>/dev/tcp/127.0.0.1/$CODEX_PROXY_PORT ) 2>/dev/null; then\n", dst);
                    fputs("  mkdir -p /data/data/com.vibe.os/files/home/.codex\n", dst);
                    fprintf(dst, "  CODEX_PROXY_PORT=$CODEX_PROXY_PORT setsid \"%s/bin/node\" \\\n", prefix);
                    fputs("    /sdcard/berry-os/vibe/codex/codex-proxy.js \\\n", dst);
                    fputs("    >/data/data/com.vibe.os/files/home/.codex/proxy.log 2>&1 </dev/null &\n", dst);
                    fputs("  disown 2>/dev/null || true\n", dst);
                    fputs("fi\n", dst);
                    fputs("\n", dst);
                    fputs("mkdir -p $PREFIX/tmp\n", dst);
                    fclose(dst);
                    chmod(bashrc_file, 0644);
                }
            }

            const char* browser_launcher =
                "#!/system/bin/sh\n"
                "url=\"$1\"\n"
                "if [ -z \"$url\" ]; then\n"
                "  echo \"usage: $0 <url>\" >&2\n"
                "  exit 1\n"
                "fi\n"
                "printf '\\033]9;9;open-url=%s\\a' \"$url\"\n";

            dst = fopen(open_bin, "w");
            if (dst) {
                fputs(browser_launcher, dst);
                fclose(dst);
                chmod(open_bin, 0755);
            }

            dst = fopen(xdg_open_bin, "w");
            if (dst) {
                fputs(browser_launcher, dst);
                fclose(dst);
                chmod(xdg_open_bin, 0755);
            }

            dst = fopen(termux_open_bin, "w");
            if (dst) {
                fputs(browser_launcher, dst);
                fclose(dst);
                chmod(termux_open_bin, 0755);
            }
        }

        if (strcmp(shell, "/system/bin/sh") == 0 || strcmp(shell, "sh") == 0) {
            execl(shell, "sh", NULL);
        } else {
            /* Use --rcfile to source our profile directly, bypassing
               /etc/profile and /etc/profile.d/ which may have Termux leftovers */
            char profile_buf[256];
            snprintf(profile_buf, sizeof(profile_buf), "%s/.profile", home_buf);
            execl(shell, shell, "--rcfile", profile_buf, "-i", NULL);
            /* Fallback */
            execl(shell, shell, "-l", NULL);
        }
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
    session_log_open();
    session_log_start(term);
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
    session_log_resize(cols, rows);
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
    if (session_log) {
        fclose(session_log);
        session_log = NULL;
    }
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
        esc_log_bytes("READ ", buf, (size_t)n);
        session_log_hex_line('O', buf, (size_t)n);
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
    session_log_hex_line('I', (const unsigned char*)data, (size_t)len);
    write(term->master_fd, data, len);
}

void terminal_paste(Terminal* term, const char* data, int len) {
    static const char paste_start[] = "\x1b[200~";
    static const char paste_end[] = "\x1b[201~";

    if (term->master_fd < 0 || !data || len <= 0) return;

    terminal_scroll_to_bottom(term);

    /* Distinct paste marker so Alt+V captures are easy to find in pty_session.log. */
    session_log_hex_line('P', (const unsigned char*)data, (size_t)len);

    if (term->bracketed_paste_mode) {
        session_log_hex_line('I', (const unsigned char*)paste_start, sizeof(paste_start) - 1);
        write(term->master_fd, paste_start, sizeof(paste_start) - 1);
    }
    write(term->master_fd, data, len);

    if (term->bracketed_paste_mode) {
        session_log_hex_line('I', (const unsigned char*)paste_end, sizeof(paste_end) - 1);
        write(term->master_fd, paste_end, sizeof(paste_end) - 1);
    }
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
        session_log_hex_line('I', (const unsigned char*)seq, strlen(seq));
        write(term->master_fd, seq, strlen(seq));
    }
}

void terminal_send_ctrl(Terminal* term, char ch) {
    if (term->master_fd < 0) return;
    char ctrl = ch & 0x1f; /* Ctrl+A = 0x01, Ctrl+C = 0x03, etc. */
    terminal_scroll_to_bottom(term);
    session_log_hex_line('I', (const unsigned char*)&ctrl, 1);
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

const char* terminal_consume_open_url(Terminal* term) {
    static char url[1024];

    if (!term || !term->pending_open_url[0]) return NULL;

    snprintf(url, sizeof(url), "%s", term->pending_open_url);
    term->pending_open_url[0] = '\0';
    return url;
}

int terminal_consume_bell(Terminal* term) {
    if (!term || !term->bell_pending) return 0;
    term->bell_pending = 0;
    return 1;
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
