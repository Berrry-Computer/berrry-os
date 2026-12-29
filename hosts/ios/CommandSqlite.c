// `sqlite3`: a compact SQLite shell over the system libsqlite3.
//
//   sqlite3 [OPTIONS] [DB [SQL...]]
//
// SQLite's own shell.c was not used: it is ~35k lines of process globals and
// exit() calls (one command thread at a time would have to own them), and
// the SDK header is 3.43 behind iOS availability gates while the app still
// deploys to iOS 16, so a matching shell.c would call functions older
// devices lack. This covers what scripts and agents use: SQL arguments or
// SQL on stdin (statements split with sqlite3_complete), output modes
// list/csv/tabs/json/line/column/table/markdown, headers, and the common dot
// commands (.tables .schema .indexes .mode .headers .separator .nullvalue
// .read .open .dump .import .output .bail .print .databases .show .quit).
// Interactive use (stdin a terminal) gets the usual prompts. Ctrl-C
// interrupts a running statement.
#include "CommandDevTools.h"
#include <ctype.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <sqlite3.h>
#ifndef BERRRY_DEVTOOLS_HARNESS
#include "../../tools/ios/vfs/berrry_vfs.h"
#include "../../tools/ios/vfs/berrry_vfs_redirect.h"
#endif

enum { MODE_LIST, MODE_CSV, MODE_TABS, MODE_JSON, MODE_LINE, MODE_COLUMN, MODE_TABLE, MODE_MARKDOWN };
static const char *modeNames[] = {"list", "csv", "tabs", "json", "line", "column", "table", "markdown"};

typedef struct {
    sqlite3 *db;
    char *dbName;
    int mode, headers, headersSet, bail, readonly, echo;
    char separator[16], rowSeparator[8], nullValue[32];
    FILE *out;      // io->out or a .output file
    BerrryToolIO *io;
    int errors;
    int quit, quitStatus;
} Shell;

static int sqliteCancelled(void *context) {
    Shell *s = context;
    return berrry_tool_cancelled(s->io);
}

static int openDb(Shell *s, const char *name) {
    if (s->db) { sqlite3_close(s->db); s->db = NULL; }
    free(s->dbName); s->dbName = strdup(name);
    int flags = s->readonly ? SQLITE_OPEN_READONLY : (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
    flags |= SQLITE_OPEN_URI;
    const char *path = name;
#ifndef BERRRY_DEVTOOLS_HARNESS
    // SQLite opens files itself: map a virtual path (/Documents/...) first.
    char real[PATH_MAX];
    if (strncmp(name, "file:", 5)) path = berrry_vfs_to_real(name, real, sizeof real) ?: name;
#endif
    if (sqlite3_open_v2(path, &s->db, flags, NULL) != SQLITE_OK) {
        fprintf(s->io->err, "Error: unable to open database \"%s\": %s\n", name, s->db ? sqlite3_errmsg(s->db) : "out of memory");
        sqlite3_close(s->db); s->db = NULL;
        return 0;
    }
    sqlite3_progress_handler(s->db, 1000, sqliteCancelled, s);
    sqlite3_busy_timeout(s->db, 2000);
    return 1;
}

static void setMode(Shell *s, int mode) {
    s->mode = mode;
    if (mode == MODE_CSV) strcpy(s->separator, ",");
    else if (mode == MODE_TABS) strcpy(s->separator, "\t");
    else if (mode == MODE_LIST) strcpy(s->separator, "|");
    // Like sqlite3: table and markdown always show headers unless told not to.
    if (!s->headersSet) s->headers = mode == MODE_TABLE || mode == MODE_MARKDOWN;
}

static void putCsv(FILE *f, const char *t, const char *sep) {
    int quote = !*t || strpbrk(t, "\"\r\n") || strstr(t, sep) || isspace((unsigned char)t[0]) ||
                isspace((unsigned char)t[strlen(t) - 1]);
    if (!quote) { fputs(t, f); return; }
    fputc('"', f);
    for (; *t; t++) { if (*t == '"') fputc('"', f); fputc(*t, f); }
    fputc('"', f);
}

static void putJsonString(FILE *f, const unsigned char *t, int n) {
    fputc('"', f);
    for (int i = 0; i < n; i++) {
        unsigned char c = t[i];
        if (c == '"' || c == '\\') { fputc('\\', f); fputc(c, f); }
        else if (c == '\n') fputs("\\n", f);
        else if (c == '\r') fputs("\\r", f);
        else if (c == '\t') fputs("\\t", f);
        else if (c < 0x20) fprintf(f, "\\u%04x", c);
        else fputc(c, f);
    }
    fputc('"', f);
}

// Display text of a column (malloc'd). Blobs in text modes as their bytes.
static char *cellText(Shell *s, sqlite3_stmt *st, int i) {
    if (sqlite3_column_type(st, i) == SQLITE_NULL) return strdup(s->nullValue);
    const unsigned char *t = sqlite3_column_text(st, i);
    return strdup(t ? (const char *)t : "");
}

static size_t displayWidth(const char *t) {
    size_t w = 0;
    for (; *t; t++) if (((unsigned char)*t & 0xC0) != 0x80) w++;
    return w;
}

typedef struct { char **cells; size_t rows, cap; int cols; } Grid;

static void flushGrid(Shell *s, Grid *g, char **names) {
    if (!g->cols) return;
    size_t *w = calloc((size_t)g->cols, sizeof *w);
    for (int c = 0; c < g->cols; c++) {
        w[c] = displayWidth(names[c]);
        for (size_t r = 0; r < g->rows; r++) { size_t x = displayWidth(g->cells[r * g->cols + c]); if (x > w[c]) w[c] = x; }
    }
    FILE *f = s->out;
    const char *open = s->mode == MODE_COLUMN ? "" : "| ", *mid = s->mode == MODE_COLUMN ? "  " : " | ",
               *close = s->mode == MODE_COLUMN ? "" : " |";
    #define RULE() do { if (s->mode == MODE_TABLE) { fputc('+', f); for (int c = 0; c < g->cols; c++) { for (size_t k = 0; k < w[c] + 2; k++) fputc('-', f); fputc('+', f); } fputc('\n', f); } } while (0)
    // centered: table/markdown headers, as sqlite3 draws them
    #define ROW(get, centered) do { fputs(open, f); for (int c = 0; c < g->cols; c++) { const char *t = get; \
        size_t pad = w[c] - displayWidth(t), before = centered ? pad / 2 : 0; \
        for (size_t k = 0; k < before; k++) fputc(' ', f); fputs(t, f); for (size_t k = before; k < pad; k++) fputc(' ', f); \
        if (c + 1 < g->cols) fputs(mid, f); } fputs(close, f); fputc('\n', f); } while (0)
    RULE();
    if (s->headers) {
        ROW(names[c], s->mode != MODE_COLUMN);
        if (s->mode == MODE_COLUMN) { for (int c = 0; c < g->cols; c++) { for (size_t k = 0; k < w[c]; k++) fputc('-', f); fputs(c + 1 < g->cols ? "  " : "\n", f); } }
        else if (s->mode == MODE_MARKDOWN) { fputc('|', f); for (int c = 0; c < g->cols; c++) { for (size_t k = 0; k < w[c] + 2; k++) fputc('-', f); fputc('|', f); } fputc('\n', f); }
        else RULE();
    }
    for (size_t r = 0; r < g->rows; r++) ROW(g->cells[r * g->cols + c], 0);
    if (g->rows || s->headers) RULE();
    #undef RULE
    #undef ROW
    free(w);
}

// Run every statement in sql. 0 ok, 1 error.
static int runSql(Shell *s, const char *sql) {
    if (!s->db) { fprintf(s->io->err, "Error: no database open\n"); return 1; }
    if (s->echo) fprintf(s->out, "%s\n", sql);
    const char *tail = sql;
    int failed = 0;
    while (tail && *tail) {
        sqlite3_stmt *st = NULL;
        const char *next = NULL;
        int rc = sqlite3_prepare_v2(s->db, tail, -1, &st, &next);
        if (rc != SQLITE_OK) {
            fprintf(s->io->err, "Error: %s\n", sqlite3_errmsg(s->db));
            failed = 1; break;
        }
        tail = next;
        if (!st) continue; // whitespace or comment
        int cols = sqlite3_column_count(st);
        char **names = calloc((size_t)cols + 1, sizeof *names);
        for (int i = 0; i < cols; i++) { const char *n = sqlite3_column_name(st, i); names[i] = strdup(n ? n : ""); }
        Grid grid = {.cols = cols};
        long row = 0;
        int jsonOpen = 0;
        size_t lineWidth = 0;
        if (s->mode == MODE_LINE) for (int i = 0; i < cols; i++) { size_t x = displayWidth(names[i]); if (x > lineWidth) lineWidth = x; }
        while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
            FILE *f = s->out;
            switch (s->mode) {
            case MODE_JSON:
                fputs(jsonOpen ? ",\n{" : "[{", f); jsonOpen = 1;
                for (int i = 0; i < cols; i++) {
                    if (i) fputc(',', f);
                    putJsonString(f, (const unsigned char *)names[i], (int)strlen(names[i]));
                    fputc(':', f);
                    int type = sqlite3_column_type(st, i);
                    if (type == SQLITE_NULL) fputs("null", f);
                    else if (type == SQLITE_INTEGER || type == SQLITE_FLOAT) {
                        const char *t = (const char *)sqlite3_column_text(st, i);
                        // inf/nan are not JSON numbers
                        if (t && (isdigit((unsigned char)t[0]) || (t[0] == '-' && isdigit((unsigned char)t[1])))) fputs(t, f);
                        else fputs("null", f);
                    } else if (type == SQLITE_BLOB) {
                        const unsigned char *b = sqlite3_column_blob(st, i); int n = sqlite3_column_bytes(st, i);
                        fputc('"', f); for (int k = 0; k < n; k++) fprintf(f, "%02x", b[k]); fputc('"', f);
                    } else putJsonString(f, sqlite3_column_text(st, i), sqlite3_column_bytes(st, i));
                }
                fputc('}', f);
                break;
            case MODE_LINE:
                if (row) fputc('\n', f);
                for (int i = 0; i < cols; i++) {
                    char *t = cellText(s, st, i);
                    fprintf(f, "%*s%s = %s\n", (int)(lineWidth - displayWidth(names[i])), "", names[i], t);
                    free(t);
                }
                break;
            case MODE_COLUMN: case MODE_TABLE: case MODE_MARKDOWN:
                if (grid.rows == grid.cap) {
                    grid.cap = grid.cap ? grid.cap * 2 : 64;
                    grid.cells = realloc(grid.cells, grid.cap * (size_t)cols * sizeof *grid.cells);
                }
                for (int i = 0; i < cols; i++) grid.cells[grid.rows * (size_t)cols + (size_t)i] = cellText(s, st, i);
                grid.rows++;
                break;
            default: // list, csv, tabs
                if (!row && s->headers) {
                    for (int i = 0; i < cols; i++) {
                        if (i) fputs(s->separator, f);
                        if (s->mode == MODE_CSV) putCsv(f, names[i], s->separator); else fputs(names[i], f);
                    }
                    fputs(s->rowSeparator, f);
                }
                for (int i = 0; i < cols; i++) {
                    if (i) fputs(s->separator, f);
                    if (sqlite3_column_type(st, i) == SQLITE_BLOB && s->mode != MODE_CSV) {
                        fwrite(sqlite3_column_blob(st, i), 1, (size_t)sqlite3_column_bytes(st, i), f);
                        continue;
                    }
                    char *t = cellText(s, st, i);
                    if (s->mode == MODE_CSV && sqlite3_column_type(st, i) != SQLITE_NULL) putCsv(f, t, s->separator); else fputs(t, f);
                    free(t);
                }
                fputs(s->rowSeparator, f);
            }
            row++;
        }
        if (jsonOpen) fputs("]\n", s->out);
        if (s->mode == MODE_COLUMN || s->mode == MODE_TABLE || s->mode == MODE_MARKDOWN) {
            if (grid.rows) flushGrid(s, &grid, names);
            for (size_t k = 0; k < grid.rows * (size_t)cols; k++) free(grid.cells[k]);
            free(grid.cells);
        }
        for (int i = 0; i < cols; i++) free(names[i]);
        free(names);
        if (rc != SQLITE_DONE) {
            if (rc == SQLITE_INTERRUPT && berrry_tool_cancelled(s->io)) fprintf(s->io->err, "Error: interrupted\n");
            else fprintf(s->io->err, "Error: %s\n", sqlite3_errmsg(s->db));
            sqlite3_finalize(st);
            failed = 1; break;
        }
        sqlite3_finalize(st);
    }
    fflush(s->out);
    return failed;
}

static int runSqlf(Shell *s, const char *fmt, const char *arg) {
    char *sql = sqlite3_mprintf(fmt, arg);
    int r = runSql(s, sql);
    sqlite3_free(sql);
    return r;
}

static void dumpTable(Shell *s, const char *table) {
    char *sql = sqlite3_mprintf("SELECT * FROM \"%w\"", table);
    sqlite3_stmt *st;
    if (sqlite3_prepare_v2(s->db, sql, -1, &st, NULL) == SQLITE_OK) {
        int cols = sqlite3_column_count(st);
        while (sqlite3_step(st) == SQLITE_ROW) {
            char *q = sqlite3_mprintf("INSERT INTO \"%w\" VALUES(", table);
            fputs(q, s->out); sqlite3_free(q);
            for (int i = 0; i < cols; i++) {
                if (i) fputc(',', s->out);
                switch (sqlite3_column_type(st, i)) {
                case SQLITE_NULL: fputs("NULL", s->out); break;
                case SQLITE_INTEGER: case SQLITE_FLOAT: fputs((const char *)sqlite3_column_text(st, i), s->out); break;
                case SQLITE_BLOB: {
                    const unsigned char *b = sqlite3_column_blob(st, i); int n = sqlite3_column_bytes(st, i);
                    fputs("X'", s->out); for (int k = 0; k < n; k++) fprintf(s->out, "%02x", b[k]); fputc('\'', s->out);
                    break;
                }
                default: { char *t = sqlite3_mprintf("%Q", sqlite3_column_text(st, i)); fputs(t, s->out); sqlite3_free(t); }
                }
            }
            fputs(");\n", s->out);
        }
    }
    sqlite3_finalize(st);
    sqlite3_free(sql);
}

static void dump(Shell *s, const char *like) {
    fputs("PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n", s->out);
    sqlite3_stmt *st;
    const char *q = "SELECT name, type, sql FROM sqlite_schema WHERE sql NOT NULL AND name NOT LIKE 'sqlite_%' "
                    "AND (?1 IS NULL OR tbl_name LIKE ?1) ORDER BY type='table' DESC, type='index', rowid";
    if (sqlite3_prepare_v2(s->db, q, -1, &st, NULL) == SQLITE_OK) {
        if (like) sqlite3_bind_text(st, 1, like, -1, SQLITE_TRANSIENT);
        while (sqlite3_step(st) == SQLITE_ROW) {
            const char *name = (const char *)sqlite3_column_text(st, 0), *type = (const char *)sqlite3_column_text(st, 1);
            fprintf(s->out, "%s;\n", sqlite3_column_text(st, 2));
            if (!strcmp(type, "table")) dumpTable(s, name);
        }
    }
    sqlite3_finalize(st);
    fputs("COMMIT;\n", s->out);
    fflush(s->out);
}

// Split one CSV record from f into fields. NULL at EOF.
static char **csvRecord(FILE *f, char sep, int *count) {
    size_t cap = 8, n = 0, len = 0, fcap = 256;
    char **fields = malloc(cap * sizeof *fields);
    char *field = malloc(fcap);
    int c, quoted = 0, any = 0;
    for (;;) {
        c = fgetc(f);
        if (c == EOF && !any) { free(field); free(fields); return NULL; }
        any = 1;
        if (quoted) {
            if (c == EOF) break;
            if (c == '"') { int d = fgetc(f); if (d == '"') { c = '"'; } else { quoted = 0; if (d != EOF) ungetc(d, f); continue; } }
        } else {
            if (c == '"' && len == 0) { quoted = 1; continue; }
            if (c == sep || c == '\n' || c == EOF || c == '\r') {
                if (c == '\r') { int d = fgetc(f); if (d != '\n' && d != EOF) ungetc(d, f); c = '\n'; }
                field[len] = 0;
                if (n == cap) fields = realloc(fields, (cap *= 2) * sizeof *fields);
                fields[n++] = strdup(field); len = 0;
                if (c != sep) break;
                continue;
            }
        }
        if (len + 2 > fcap) field = realloc(field, fcap *= 2);
        field[len++] = (char)c;
    }
    free(field);
    *count = (int)n;
    return fields;
}

static int importCsv(Shell *s, const char *file, const char *table) {
    FILE *f = fopen(file, "r");
    if (!f) { fprintf(s->io->err, "Error: cannot open \"%s\": %s\n", file, strerror(errno)); return 1; }
    char sep = s->mode == MODE_TABS ? '\t' : s->mode == MODE_CSV ? ',' : s->separator[0];
    char *check = sqlite3_mprintf("SELECT 1 FROM \"%w\" LIMIT 0", table);
    sqlite3_stmt *st = NULL;
    int exists = sqlite3_prepare_v2(s->db, check, -1, &st, NULL) == SQLITE_OK;
    sqlite3_finalize(st); sqlite3_free(check);
    int cols = 0;
    char **fields;
    if (!exists) { // header row names the columns
        fields = csvRecord(f, sep, &cols);
        if (!fields) { fclose(f); fprintf(s->io->err, "Error: %s is empty\n", file); return 1; }
        char *sql = sqlite3_mprintf("CREATE TABLE \"%w\"(", table);
        for (int i = 0; i < cols; i++) { char *n = sqlite3_mprintf("%s%s\"%w\" TEXT", sql, i ? "," : "", fields[i]); sqlite3_free(sql); sql = n; free(fields[i]); }
        free(fields);
        char *n = sqlite3_mprintf("%s)", sql); sqlite3_free(sql); sql = n;
        int r = runSql(s, sql); sqlite3_free(sql);
        if (r) { fclose(f); return 1; }
    } else {
        char *q = sqlite3_mprintf("SELECT * FROM \"%w\"", table);
        if (sqlite3_prepare_v2(s->db, q, -1, &st, NULL) == SQLITE_OK) cols = sqlite3_column_count(st);
        sqlite3_finalize(st); sqlite3_free(q);
    }
    char *ins = sqlite3_mprintf("INSERT INTO \"%w\" VALUES(", table);
    for (int i = 0; i < cols; i++) { char *n = sqlite3_mprintf("%s%s?", ins, i ? "," : ""); sqlite3_free(ins); ins = n; }
    char *n = sqlite3_mprintf("%s)", ins); sqlite3_free(ins); ins = n;
    if (sqlite3_prepare_v2(s->db, ins, -1, &st, NULL) != SQLITE_OK) {
        fprintf(s->io->err, "Error: %s\n", sqlite3_errmsg(s->db)); sqlite3_free(ins); fclose(f); return 1;
    }
    sqlite3_free(ins);
    sqlite3_exec(s->db, "BEGIN", NULL, NULL, NULL);
    int count, line = exists ? 0 : 1, bad = 0;
    while ((fields = csvRecord(f, sep, &count))) {
        line++;
        if (count == 1 && !fields[0][0]) { free(fields[0]); free(fields); continue; }
        if (count != cols) { fprintf(s->io->err, "%s:%d: expected %d columns but found %d\n", file, line, cols, count); bad = 1; }
        for (int i = 0; i < cols; i++) {
            if (i < count) sqlite3_bind_text(st, i + 1, fields[i], -1, SQLITE_TRANSIENT); else sqlite3_bind_null(st, i + 1);
        }
        for (int i = 0; i < count; i++) free(fields[i]);
        free(fields);
        if (sqlite3_step(st) != SQLITE_DONE) { fprintf(s->io->err, "%s:%d: %s\n", file, line, sqlite3_errmsg(s->db)); bad = 1; }
        sqlite3_reset(st);
    }
    sqlite3_finalize(st);
    sqlite3_exec(s->db, "COMMIT", NULL, NULL, NULL);
    fclose(f);
    return bad;
}

static int processInput(Shell *s, FILE *in, int interactive);

static void dotHelp(FILE *f) {
    fputs(".bail on|off           stop after the first error\n"
          ".databases             list attached databases\n"
          ".dump [TABLE]          SQL text of the database (or matching tables)\n"
          ".exit [CODE]           exit (also .quit)\n"
          ".headers on|off        show column names\n"
          ".help                  this help\n"
          ".import FILE TABLE     load CSV (mode csv/tabs/list separator); creates TABLE from the header\n"
          ".indexes [TABLE]       list indexes\n"
          ".mode MODE             list csv tabs json line column table markdown\n"
          ".nullvalue TEXT        text shown for NULL\n"
          ".open FILE             close this database and open FILE\n"
          ".output [FILE]         send output to FILE, or back to stdout\n"
          ".print TEXT...         print text\n"
          ".read FILE             run SQL and dot commands from FILE\n"
          ".schema [PATTERN]      CREATE statements\n"
          ".separator COL [ROW]   separators for list/csv output\n"
          ".show                  current settings\n"
          ".tables [PATTERN]      list tables and views\n", f);
}

static char *unquoteArg(char **p) {
    while (isspace((unsigned char)**p)) (*p)++;
    if (!**p) return NULL;
    char *start = *p, q = 0;
    if (*start == '"' || *start == '\'') { q = *start; start++; (*p)++; }
    char *out = start, *r = start;
    while (*r && (q ? *r != q : !isspace((unsigned char)*r))) {
        if (q == '"' && *r == '\\' && r[1]) { r++; *out++ = *r == 'n' ? '\n' : *r == 't' ? '\t' : *r; r++; continue; }
        *out++ = *r++;
    }
    if (*r) r++;
    *out = 0;
    *p = r;
    return start;
}

// 0 ok, 1 error.
static int dotCommand(Shell *s, char *line) {
    char *p = line + 1;
    char *argv[8]; int argc = 0;
    char *a;
    while (argc < 8 && (a = unquoteArg(&p))) argv[argc++] = a;
    if (!argc) return 0;
    const char *c = argv[0];
    #define IS(x) (!strcmp(c, x))
    if (IS("quit") || IS("exit") || IS("q")) { s->quit = 1; s->quitStatus = argc > 1 ? atoi(argv[1]) : 0; return 0; }
    if (IS("help")) { dotHelp(s->out); return 0; }
    if (IS("bail")) { s->bail = argc > 1 && (!strcmp(argv[1], "on") || !strcmp(argv[1], "1")); return 0; }
    if (IS("headers") || IS("header")) { s->headers = argc > 1 && (!strcmp(argv[1], "on") || !strcmp(argv[1], "1")); s->headersSet = 1; return 0; }
    if (IS("echo")) { s->echo = argc > 1 && !strcmp(argv[1], "on"); return 0; }
    if (IS("mode")) {
        if (argc < 2) { fprintf(s->out, "current output mode: %s\n", modeNames[s->mode]); return 0; }
        for (int i = 0; i < 8; i++) if (!strcmp(argv[1], modeNames[i])) { setMode(s, i); return 0; }
        if (!strcmp(argv[1], "tab")) { setMode(s, MODE_TABS); return 0; }
        fprintf(s->io->err, "Error: mode should be one of: list csv tabs json line column table markdown\n");
        return 1;
    }
    if (IS("separator")) {
        if (argc > 1) snprintf(s->separator, sizeof s->separator, "%s", argv[1]);
        if (argc > 2) snprintf(s->rowSeparator, sizeof s->rowSeparator, "%s", argv[2]);
        return 0;
    }
    if (IS("nullvalue")) { snprintf(s->nullValue, sizeof s->nullValue, "%s", argc > 1 ? argv[1] : ""); return 0; }
    if (IS("print")) { for (int i = 1; i < argc; i++) fprintf(s->out, "%s%s", i > 1 ? " " : "", argv[i]); fputc('\n', s->out); return 0; }
    if (IS("show")) {
        fprintf(s->out, "     bail: %s\n  headers: %s\n     mode: %s\nnullvalue: \"%s\"\nseparator: \"%s\"\n filename: %s\n",
                s->bail ? "on" : "off", s->headers ? "on" : "off", modeNames[s->mode], s->nullValue, s->separator, s->dbName ? s->dbName : "");
        return 0;
    }
    if (IS("open")) { return argc > 1 && openDb(s, argv[argc - 1]) ? 0 : 1; }
    if (IS("databases")) {
        int saved = s->mode, h = s->headers; s->mode = MODE_LIST; s->headers = 0;
        char sep[16]; memcpy(sep, s->separator, sizeof sep); strcpy(s->separator, ": ");
        int r = runSql(s, "SELECT name, file FROM pragma_database_list");
        s->mode = saved; s->headers = h; memcpy(s->separator, sep, sizeof sep);
        return r;
    }
    if (IS("tables")) {
        int saved = s->mode, h = s->headers; s->mode = MODE_LIST; s->headers = 0;
        int r = runSqlf(s, "SELECT name FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%%' "
                           "AND name LIKE coalesce(%Q,'%%') ORDER BY 1", argc > 1 ? argv[1] : NULL);
        s->mode = saved; s->headers = h;
        return r;
    }
    if (IS("indexes") || IS("indices")) {
        int saved = s->mode, h = s->headers; s->mode = MODE_LIST; s->headers = 0;
        int r = runSqlf(s, "SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name LIKE coalesce(%Q,'%%') ORDER BY 1",
                        argc > 1 ? argv[1] : NULL);
        s->mode = saved; s->headers = h;
        return r;
    }
    if (IS("schema")) {
        int saved = s->mode, h = s->headers; s->mode = MODE_LIST; s->headers = 0;
        const char *pattern = argc > 1 ? argv[1] : NULL;
        char *sql = sqlite3_mprintf("SELECT sql || ';' FROM sqlite_schema WHERE sql NOT NULL AND name NOT LIKE 'sqlite_%%' "
                                    "AND (tbl_name LIKE coalesce(%Q,'%%') OR name LIKE coalesce(%Q,'%%')) "
                                    "ORDER BY tbl_name, type DESC, name", pattern, pattern);
        int r = runSql(s, sql);
        sqlite3_free(sql);
        s->mode = saved; s->headers = h;
        return r;
    }
    if (IS("dump")) { dump(s, argc > 1 ? argv[1] : NULL); return 0; }
    if (IS("import")) {
        if (argc < 3) { fprintf(s->io->err, "usage: .import FILE TABLE\n"); return 1; }
        // skip options like --csv / --skip 1 (only --csv is meaningful here)
        int fi = 1;
        while (fi < argc && argv[fi][0] == '-') { if (!strcmp(argv[fi], "--csv")) setMode(s, MODE_CSV); fi++; }
        if (fi + 1 >= argc) { fprintf(s->io->err, "usage: .import FILE TABLE\n"); return 1; }
        return importCsv(s, argv[fi], argv[fi + 1]);
    }
    if (IS("read")) {
        if (argc < 2) { fprintf(s->io->err, "usage: .read FILE\n"); return 1; }
        FILE *f = fopen(argv[1], "r");
        if (!f) { fprintf(s->io->err, "Error: cannot open \"%s\"\n", argv[1]); return 1; }
        int r = processInput(s, f, 0);
        fclose(f);
        return r;
    }
    if (IS("output") || IS("once")) {
        if (s->out != s->io->out) fclose(s->out);
        s->out = s->io->out;
        if (argc > 1 && strcmp(argv[1], "stdout")) {
            FILE *f = fopen(argv[1], "w");
            if (!f) { fprintf(s->io->err, "Error: cannot open \"%s\"\n", argv[1]); return 1; }
            s->out = f;
        }
        return 0;
    }
    if (IS("timeout")) { if (argc > 1) sqlite3_busy_timeout(s->db, atoi(argv[1])); return 0; }
    fprintf(s->io->err, "Error: unknown command or invalid arguments: \"%s\". Enter \".help\" for help\n", c);
    return 1;
    #undef IS
}

// Read SQL and dot commands until EOF or .quit. 0 ok, 1 some error.
static int processInput(Shell *s, FILE *in, int interactive) {
    char *line = NULL; size_t cap = 0;
    char *sql = NULL; size_t len = 0, sqlCap = 0;
    int failed = 0;
    for (;;) {
        if (interactive) { fputs(len ? "   ...> " : "sqlite> ", s->io->out); fflush(s->io->out); }
        ssize_t n = getline(&line, &cap, in);
        if (n < 0 || berrry_tool_cancelled(s->io)) break;
        if (!len) {
            char *t = line; while (isspace((unsigned char)*t)) t++;
            if (*t == '.') {
                t[strcspn(t, "\r\n")] = 0;
                if (dotCommand(s, t)) { failed = 1; s->errors++; if (s->bail) break; }
                if (s->quit) break;
                continue;
            }
            if (!*t) continue;
        }
        if (len + (size_t)n + 1 > sqlCap) { sqlCap = (len + (size_t)n + 1) * 2; sql = realloc(sql, sqlCap); }
        memcpy(sql + len, line, (size_t)n); len += (size_t)n; sql[len] = 0;
        if (sqlite3_complete(sql)) {
            if (runSql(s, sql)) { failed = 1; s->errors++; if (s->bail) { len = 0; break; } }
            len = 0;
        }
    }
    if (len) {
        // A last statement without ';'
        char *t = sql; while (isspace((unsigned char)*t)) t++;
        if (*t && runSql(s, sql)) { failed = 1; s->errors++; }
    }
    if (interactive) fputc('\n', s->io->out);
    free(line); free(sql);
    return failed;
}

static void sqliteUsage(FILE *f) {
    fprintf(f, "usage: sqlite3 [OPTIONS] [DB [SQL...]]\n"
               "Run each SQL argument against DB (default: an in-memory database), or\n"
               "read SQL and dot commands from stdin. Exit 1 if any statement failed.\n"
               "  -json -csv -tabs -line -list -column -table -markdown   output mode\n"
               "  -header / -noheader   column names on/off\n"
               "  -separator SEP        column separator (list/csv)\n"
               "  -newline SEP          row separator\n"
               "  -nullvalue TEXT       text for NULL\n"
               "  -cmd COMMAND          run COMMAND (SQL or .dot) before the rest\n"
               "  -init FILE            run FILE first\n"
               "  -bail                 stop at the first error\n"
               "  -readonly             open read-only\n"
               "  -echo                 print each statement before running it\n"
               "  -batch / -interactive force non-interactive / interactive input\n"
               "  -version              SQLite version\n"
               "Dot commands: sqlite3 :memory: .help\n");
}

int berrry_tool_sqlite3(int argc, char **argv, BerrryToolIO *io) {
    Shell s; memset(&s, 0, sizeof s);
    s.io = io; s.out = io->out;
    strcpy(s.separator, "|"); strcpy(s.rowSeparator, "\n");
    char **cmds = calloc((size_t)argc, sizeof *cmds), **sqls = calloc((size_t)argc, sizeof *sqls);
    int ncmd = 0, nsql = 0, interactive = io->interactive, status = 0;
    const char *dbName = NULL, *initFile = NULL;
    int mode = MODE_LIST;
    for (int i = 1; i < argc; i++) {
        char *a = argv[i];
        if (a[0] == '-' && a[1] && !dbName) {
            if (a[1] == '-') a++; // --json works too
            #define OPT(x) (!strcmp(a, x))
            if (OPT("-help") || OPT("-h")) { sqliteUsage(io->out); goto done; }
            else if (OPT("-version")) { fprintf(io->out, "%s %s\n", sqlite3_libversion(), sqlite3_sourceid()); goto done; }
            else if (OPT("-json")) mode = MODE_JSON;
            else if (OPT("-csv")) mode = MODE_CSV;
            else if (OPT("-tabs")) mode = MODE_TABS;
            else if (OPT("-line")) mode = MODE_LINE;
            else if (OPT("-list")) mode = MODE_LIST;
            else if (OPT("-column")) mode = MODE_COLUMN;
            else if (OPT("-table") || OPT("-box")) mode = MODE_TABLE;
            else if (OPT("-markdown")) mode = MODE_MARKDOWN;
            else if (OPT("-header") || OPT("-headers")) { s.headers = 1; s.headersSet = 1; }
            else if (OPT("-noheader")) { s.headers = 0; s.headersSet = 1; }
            else if (OPT("-bail")) s.bail = 1;
            else if (OPT("-readonly")) s.readonly = 1;
            else if (OPT("-echo")) s.echo = 1;
            else if (OPT("-batch")) interactive = 0;
            else if (OPT("-interactive")) interactive = 1;
            else if (OPT("-separator") && i + 1 < argc) snprintf(s.separator, sizeof s.separator, "%s", argv[++i]);
            else if (OPT("-newline") && i + 1 < argc) snprintf(s.rowSeparator, sizeof s.rowSeparator, "%s", argv[++i]);
            else if (OPT("-nullvalue") && i + 1 < argc) snprintf(s.nullValue, sizeof s.nullValue, "%s", argv[++i]);
            else if (OPT("-cmd") && i + 1 < argc) cmds[ncmd++] = argv[++i];
            else if (OPT("-init") && i + 1 < argc) { initFile = argv[++i]; }
            else { fprintf(io->err, "sqlite3: unknown option: %s\nUse -help for a list of options.\n", argv[i]); status = 1; goto done; }
            #undef OPT
            continue;
        }
        if (!dbName) dbName = a; else sqls[nsql++] = a;
    }
    char savedSep[16]; memcpy(savedSep, s.separator, sizeof savedSep);
    int explicitSep = strcmp(savedSep, "|") != 0;
    setMode(&s, mode);
    if (explicitSep) memcpy(s.separator, savedSep, sizeof savedSep);
    if (!openDb(&s, dbName ? dbName : ":memory:")) { status = 1; goto done; }
    if (initFile) {
        FILE *f = fopen(initFile, "r");
        if (!f) { fprintf(io->err, "Error: cannot open \"%s\"\n", initFile); status = 1; goto done; }
        if (processInput(&s, f, 0)) status = 1;
        fclose(f);
    }
    for (int i = 0; i < ncmd && !s.quit; i++) {
        int r = cmds[i][0] == '.' ? dotCommand(&s, cmds[i]) : runSql(&s, cmds[i]);
        if (r) { status = 1; if (s.bail) goto done; }
    }
    if (nsql) {
        for (int i = 0; i < nsql && !s.quit; i++) {
            if (berrry_tool_cancelled(io)) { status = 130; break; }
            int r = sqls[i][0] == '.' ? dotCommand(&s, sqls[i]) : runSql(&s, sqls[i]);
            if (r) { status = 1; if (s.bail) break; }
        }
    } else if (!s.quit) {
        if (interactive) fprintf(io->out, "SQLite version %s\nEnter \".help\" for usage hints.\n%s",
                                 sqlite3_libversion(), dbName ? "" : "Connected to a transient in-memory database.\n");
        if (processInput(&s, io->in, interactive)) status = 1;
    }
    if (s.quit) status = s.quitStatus;
done:
    if (s.out && s.out != io->out) fclose(s.out);
    if (s.db) sqlite3_close(s.db);
    free(s.dbName);
    free(cmds); free(sqls);
    fflush(io->out);
    return berrry_tool_cancelled(io) ? 130 : status;
}
