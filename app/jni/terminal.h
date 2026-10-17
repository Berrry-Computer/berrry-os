#ifndef TERMINAL_H
#define TERMINAL_H

#include <stdint.h>

#define TERM_MAX_COLS 80
#define TERM_MAX_ROWS 50
#define TERM_CELL_W 10
#define TERM_CELL_H 20
#define TERM_FONT_SIZE 16
#define TERM_SCROLLBACK 500

/* Default runtime size */
#define TERM_DEFAULT_COLS 60
#define TERM_DEFAULT_ROWS 38

/* Cell attributes */
#define ATTR_BOLD    (1 << 0)
#define ATTR_INVERSE (1 << 1)
#define ATTR_DIM     (1 << 2)

typedef struct {
    uint32_t ch;    /* Unicode codepoint (or 0/32 for empty) */
    uint8_t attr;   /* ATTR_* flags */
    uint8_t flags;  /* CELL_* flags */
    uint8_t dirty;  /* needs redraw */
} TermCell;

#define CELL_CONTINUATION (1 << 0)

typedef struct {
    /* PTY */
    int master_fd;
    int child_pid;
    int alive;

    /* Runtime dimensions */
    int cols, rows;

    /* Screen buffer */
    TermCell cells[TERM_MAX_ROWS][TERM_MAX_COLS];
    uint8_t row_wrapped[TERM_MAX_ROWS]; /* Nonzero = columns continued onto the next row. */
    int cursor_row, cursor_col;
    int cursor_visible;

    /* Scrollback */
    TermCell scrollback[TERM_SCROLLBACK][TERM_MAX_COLS];
    uint8_t scrollback_wrapped[TERM_SCROLLBACK];
    uint8_t scrollback_cols[TERM_SCROLLBACK];
    int scrollback_count;  /* total lines in scrollback */
    int scroll_offset;     /* 0 = live, >0 = scrolled up N lines */

    /* Saved cursor state */
    int dec_saved_row, dec_saved_col;
    int dec_saved_wrap_pending;
    int csi_saved_row, csi_saved_col;
    int csi_saved_wrap_pending;

    /* ANSI parser state */
    enum {
        PS_NORMAL,
        PS_ESC,
        PS_CSI,
        PS_OSC,
        PS_OSC_ESC,
        PS_DCS,
        PS_DCS_ESC,
        PS_PM,
        PS_PM_ESC,
        PS_APC,
        PS_APC_ESC,
        PS_CHARSET
    } parse_state;
    char csi_buf[64];
    int csi_len;
    char osc_buf[1024];
    int osc_len;

    /* UTF-8 decoder */
    int utf8_remain;
    uint32_t utf8_codepoint;

    /* Current SGR attributes */
    uint8_t current_attr;
    uint32_t last_printed_ch;
    uint8_t last_printed_attr;

    /* Alternate screen buffer */
    TermCell alt_cells[TERM_MAX_ROWS][TERM_MAX_COLS];
    uint8_t alt_row_wrapped[TERM_MAX_ROWS];
    int alt_cursor_row, alt_cursor_col;
    int using_alt_screen;

    /* Synchronized output (DECSET/DECRST ?2026) */
    int sync_output_mode;
    TermCell sync_cells[TERM_MAX_ROWS][TERM_MAX_COLS];
    int sync_cursor_row, sync_cursor_col;
    int sync_cursor_visible;
    int sync_using_alt_screen;

    /* Scroll region */
    int scroll_top, scroll_bottom;

    /* Modes */
    int cursor_key_mode;   /* DECCKM */
    int auto_wrap;         /* DECAWM — wrap at right margin */
    int origin_mode;       /* DECOM */
    int insert_mode;       /* IRM */
    int keypad_application_mode;
    int mouse_tracking_mode;   /* 0/1000/1002/1003 */
    int mouse_sgr_mode;        /* 1006 */
    int focus_reporting_mode;  /* 1004 */
    int bracketed_paste_mode;  /* 2004 */
    int keyboard_protocol_mode; /* 2031 / CSI-u style keyboard flags */
    int wrap_pending;

    /* App-facing terminal events */
    char pending_open_url[1024];
    int bell_pending;

    /* Full redraw needed */
    int full_dirty;
} Terminal;

/* Lifecycle */
int  terminal_start(Terminal* term, const char* shell);
void terminal_destroy(Terminal* term);
int  terminal_alive(Terminal* term);

/* Resize */
void terminal_resize(Terminal* term, int cols, int rows);

/* I/O */
int  terminal_read(Terminal* term);           /* read from PTY, parse into cells */
void terminal_write(Terminal* term, const char* data, int len);  /* write to PTY */
void terminal_send_key(Terminal* term, const char* key_name);    /* "up","down","left","right","home","end","pgup","pgdown","tab" */
void terminal_send_ctrl(Terminal* term, char ch);                /* send Ctrl+ch */
void terminal_paste(Terminal* term, const char* data, int len);  /* exact paste; bracketed when enabled */

/* Debug */
void terminal_dump(Terminal* term, const char* path);

/* Scroll */
void terminal_scroll_up(Terminal* term, int lines);
void terminal_scroll_down(Terminal* term, int lines);
void terminal_scroll_to_bottom(Terminal* term);
const char* terminal_consume_open_url(Terminal* term);
int terminal_consume_bell(Terminal* term);

#endif
