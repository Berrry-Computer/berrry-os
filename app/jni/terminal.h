#ifndef TERMINAL_H
#define TERMINAL_H

#include "renderer.h"
#include "font.h"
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
    char ch;        /* ASCII character (or 0 for empty) */
    uint8_t attr;   /* ATTR_* flags */
    uint8_t dirty;  /* needs redraw */
} TermCell;

typedef struct {
    /* PTY */
    int master_fd;
    int child_pid;
    int alive;

    /* Runtime dimensions */
    int cols, rows;

    /* Screen buffer */
    TermCell cells[TERM_MAX_ROWS][TERM_MAX_COLS];
    int cursor_row, cursor_col;
    int cursor_visible;

    /* Scrollback */
    TermCell scrollback[TERM_SCROLLBACK][TERM_MAX_COLS];
    int scrollback_count;  /* total lines in scrollback */
    int scroll_offset;     /* 0 = live, >0 = scrolled up N lines */

    /* Saved cursor (for ESC 7 / ESC 8) */
    int saved_row, saved_col;

    /* ANSI parser state */
    enum { PS_NORMAL, PS_ESC, PS_CSI, PS_OSC } parse_state;
    char csi_buf[64];
    int csi_len;

    /* Alternate screen buffer */
    TermCell alt_cells[TERM_MAX_ROWS][TERM_MAX_COLS];
    int alt_cursor_row, alt_cursor_col;
    int using_alt_screen;

    /* Scroll region */
    int scroll_top, scroll_bottom;

    /* Modes */
    int auto_wrap;         /* DECAWM — wrap at right margin */
    int origin_mode;       /* DECOM */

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

/* Rendering */
void terminal_render(Terminal* term, FrameBuffer* fb, FontRenderer* font, int ox, int oy);

/* Scroll */
void terminal_scroll_up(Terminal* term, int lines);
void terminal_scroll_down(Terminal* term, int lines);
void terminal_scroll_to_bottom(Terminal* term);

#endif
