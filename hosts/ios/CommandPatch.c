// `patch`: apply a unified diff (diff -u, git diff) to files.
//
//   patch [-pN] [-R] [--dry-run] [-N] [-s] [-d DIR] [-i PATCH] [-o OUT] [--no-backup-if-mismatch] [FILE [PATCH]]
//
// Hunks are found at their line number, else at the nearest offset, else
// with up to 2 lines of outer context dropped (GNU's default fuzz). A patch
// that is already applied is detected and skipped. Failed hunks go to
// FILE.rej. Git binary patches, renames with content (`rename from`) and
// context diffs (diff -c) are refused. Exit 0 all applied, 1 some hunk
// failed or was skipped, 2 trouble.
#include "CommandDevTools.h"
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#ifndef BERRRY_DEVTOOLS_HARNESS
#include "../../tools/ios/vfs/berrry_vfs_redirect.h"
#endif

typedef struct { char *s; size_t n; } Line; // n excludes the newline
typedef struct {
    Line *v; size_t count, cap;
    int lastNewline; // the last line ends with \n
} Lines;

typedef struct {
    long oldStart, oldCount, newStart, newCount;
    // Each body line: ' ', '-', '+' and its text. noNewlineOld/New: the
    // last old/new line has no trailing newline.
    char *kind; Line *text; size_t count, cap;
    int noNewlineOld, noNewlineNew;
    char *header; // the @@ line, for .rej
} Hunk;

typedef struct {
    char *oldName, *newName; // as written (before -p)
    int oldNull, newNull;    // /dev/null
    int binary, rename, git, named;
    Hunk *hunks; size_t count, cap;
} FilePatch;

static void *grow(void *p, size_t *cap, size_t need, size_t size) {
    if (need <= *cap) return p;
    size_t c = *cap ? *cap * 2 : 16;
    while (c < need) c *= 2;
    void *q = realloc(p, c * size);
    if (!q) return NULL;
    *cap = c;
    return q;
}

static int pushLine(Lines *l, char *s, size_t n) {
    Line *v = grow(l->v, &l->cap, l->count + 1, sizeof *v);
    if (!v) return 0;
    l->v = v; l->v[l->count++] = (Line){s, n};
    return 1;
}

// Split a buffer (kept alive by the caller) into lines.
static int splitLines(char *buf, size_t len, Lines *out) {
    memset(out, 0, sizeof *out);
    size_t start = 0;
    out->lastNewline = 1;
    for (size_t i = 0; i < len; i++) if (buf[i] == '\n') {
        if (!pushLine(out, buf + start, i - start)) return 0;
        start = i + 1;
    }
    if (start < len) { if (!pushLine(out, buf + start, len - start)) return 0; out->lastNewline = 0; }
    return 1;
}

static char *readAll(FILE *f, size_t *len) {
    size_t cap = 65536, n = 0;
    char *buf = malloc(cap);
    if (!buf) return NULL;
    for (;;) {
        if (n == cap) { char *b = realloc(buf, cap *= 2); if (!b) { free(buf); return NULL; } buf = b; }
        size_t r = fread(buf + n, 1, cap - n, f);
        n += r;
        if (r == 0) break;
    }
    *len = n;
    return buf;
}

static char *readFile(const char *path, size_t *len) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    char *b = readAll(f, len);
    fclose(f);
    return b;
}

// The name on a ---/+++ line: up to a tab (diff -u timestamps), unquoted.
static char *headerName(const char *s, size_t n) {
    while (n && (*s == ' ' || *s == '\t')) { s++; n--; }
    size_t end = 0;
    char *name = malloc(n + 1);
    if (!name) return NULL;
    if (n && *s == '"') { // git's C-quoted name
        size_t j = 0;
        for (size_t i = 1; i < n && s[i] != '"'; i++) {
            if (s[i] == '\\' && i + 1 < n) {
                char c = s[++i];
                if (c >= '0' && c <= '7' && i + 2 < n) { name[j++] = (char)((c - '0') * 64 + (s[i + 1] - '0') * 8 + (s[i + 2] - '0')); i += 2; }
                else name[j++] = c == 'n' ? '\n' : c == 't' ? '\t' : c;
            } else name[j++] = s[i];
        }
        name[j] = 0;
        return name;
    }
    while (end < n && s[end] != '\t') end++;
    // `diff -u` puts a date after the tab; some tools after two spaces.
    const char *dated = NULL;
    for (size_t i = 0; i + 1 < end; i++) if (s[i] == ' ' && s[i + 1] == ' ') { dated = s + i; break; }
    if (dated) end = (size_t)(dated - s);
    while (end && (s[end - 1] == ' ' || s[end - 1] == '\r')) end--;
    memcpy(name, s, end); name[end] = 0;
    return name;
}

static int startsWith(const Line *l, const char *p) {
    size_t n = strlen(p);
    return l->n >= n && !memcmp(l->s, p, n);
}

static int parseRange(const char **p, long *start, long *count) {
    char *end;
    *start = strtol(*p, &end, 10);
    if (end == *p) return 0;
    *count = 1;
    if (*end == ',') { const char *q = end + 1; *count = strtol(q, &end, 10); if (end == q) return 0; }
    *p = end;
    return 1;
}

static int addHunkLine(Hunk *h, char kind, char *s, size_t n) {
    if (h->count + 1 > h->cap) {
        size_t c = h->cap ? h->cap * 2 : 16;
        char *k = realloc(h->kind, c);
        if (!k) return 0;
        h->kind = k;
        Line *t = realloc(h->text, c * sizeof *t);
        if (!t) return 0;
        h->text = t; h->cap = c;
    }
    h->kind[h->count] = kind; h->text[h->count] = (Line){s, n}; h->count++;
    return 1;
}

static void freePatches(FilePatch *fp, size_t count) {
    for (size_t i = 0; i < count; i++) {
        free(fp[i].oldName); free(fp[i].newName);
        for (size_t j = 0; j < fp[i].count; j++) { free(fp[i].hunks[j].kind); free(fp[i].hunks[j].text); free(fp[i].hunks[j].header); }
        free(fp[i].hunks);
    }
    free(fp);
}

static char *gitName(const char *s, size_t n, int second) {
    // "diff --git a/x b/y": split at " b/" (names with spaces are rare).
    const char *mid = NULL;
    for (size_t i = 0; i + 3 <= n; i++) if (!memcmp(s + i, " b/", 3)) mid = s + i;
    if (!mid) return NULL;
    const char *from = second ? mid + 1 : s;
    size_t len = second ? (size_t)(s + n - from) : (size_t)(mid - s);
    char *name = malloc(len + 1);
    if (!name) return NULL;
    memcpy(name, from, len); name[len] = 0;
    return name;
}

// Parse every file section. Returns the count, or -1 with a message.
static long parsePatch(Lines *pl, FilePatch **out, BerrryToolIO *io) {
    FilePatch *fps = NULL; size_t count = 0, cap = 0;
    FilePatch *cur = NULL;
    size_t i = 0;
    while (i < pl->count) {
        Line *l = &pl->v[i];
        if (startsWith(l, "diff --git ")) {
            fps = grow(fps, &cap, count + 1, sizeof *fps);
            if (!fps) return -1;
            cur = &fps[count++]; memset(cur, 0, sizeof *cur);
            cur->oldName = gitName(l->s + 11, l->n - 11, 0);
            cur->newName = gitName(l->s + 11, l->n - 11, 1);
            cur->git = 1;
            i++;
            continue;
        }
        if (cur && (startsWith(l, "GIT binary patch") || startsWith(l, "Binary files "))) { cur->binary = 1; i++; continue; }
        if (cur && startsWith(l, "rename from ")) { cur->rename = 1; i++; continue; }
        if (cur && startsWith(l, "new file mode")) { cur->oldNull = 1; i++; continue; }
        if (cur && startsWith(l, "deleted file mode")) { cur->newNull = 1; i++; continue; }
        if (startsWith(l, "--- ") && i + 1 < pl->count && startsWith(&pl->v[i + 1], "+++ ")) {
            char *oldName = headerName(l->s + 4, l->n - 4);
            char *newName = headerName(pl->v[i + 1].s + 4, pl->v[i + 1].n - 4);
            // A ---/+++ pair right after a `diff --git` header belongs to it.
            if (!cur || cur->named || cur->count || !cur->git) {
                fps = grow(fps, &cap, count + 1, sizeof *fps);
                if (!fps) return -1;
                cur = &fps[count++]; memset(cur, 0, sizeof *cur);
            }
            cur->named = 1;
            if (!strcmp(oldName, "/dev/null")) cur->oldNull = 1; else { free(cur->oldName); cur->oldName = oldName; oldName = NULL; }
            if (!strcmp(newName, "/dev/null")) cur->newNull = 1; else { free(cur->newName); cur->newName = newName; newName = NULL; }
            free(oldName); free(newName);
            i += 2;
            continue;
        }
        if (startsWith(l, "@@ -") && cur) {
            Hunk h; memset(&h, 0, sizeof h);
            const char *p = l->s + 4;
            if (!parseRange(&p, &h.oldStart, &h.oldCount) || strncmp(p, " +", 2)) {
                fprintf(io->err, "patch: malformed hunk header at line %zu\n", i + 1); return -1;
            }
            p += 2;
            if (!parseRange(&p, &h.newStart, &h.newCount)) { fprintf(io->err, "patch: malformed hunk header at line %zu\n", i + 1); return -1; }
            h.header = strndup(l->s, l->n);
            i++;
            long oldLeft = h.oldCount, newLeft = h.newCount;
            while (i < pl->count && (oldLeft > 0 || newLeft > 0)) {
                Line *b = &pl->v[i];
                char k = b->n ? b->s[0] : ' '; // an empty line is an empty context line
                char *s = b->n ? b->s + 1 : b->s; size_t n = b->n ? b->n - 1 : 0;
                if (n && s[n - 1] == '\r' && k != ' ' && k != '-' && k != '+') n--;
                if (k == '\\') { i++; continue; }
                if (k != ' ' && k != '-' && k != '+') break;
                if (!addHunkLine(&h, k, s, n)) return -1;
                if (k != '+') oldLeft--;
                if (k != '-') newLeft--;
                i++;
            }
            if (oldLeft > 0 || newLeft > 0) {
                fprintf(io->err, "patch: hunk at line %ld ends early (patch truncated?)\n", h.oldStart);
                free(h.kind); free(h.text); free(h.header);
                *out = fps; return -(long)count - 2;
            }
            // "\ No newline at end of file" right after the last old/new line.
            while (i < pl->count && pl->v[i].n && pl->v[i].s[0] == '\\') {
                char prev = h.count ? h.kind[h.count - 1] : ' ';
                if (prev == '-') h.noNewlineOld = 1;
                else if (prev == '+') h.noNewlineNew = 1;
                else h.noNewlineOld = h.noNewlineNew = 1;
                i++;
            }
            Hunk *hs = grow(cur->hunks, &cur->cap, cur->count + 1, sizeof *hs);
            if (!hs) return -1;
            cur->hunks = hs; cur->hunks[cur->count++] = h;
            continue;
        }
        i++;
    }
    *out = fps;
    return (long)count;
}

static int exists(const char *path) { struct stat st; return path && stat(path, &st) == 0 && S_ISREG(st.st_mode); }

static const char *stripPath(const char *name, int strip) {
    if (strip < 0) { const char *b = strrchr(name, '/'); return b ? b + 1 : name; }
    const char *p = name;
    for (int k = 0; k < strip; k++) {
        const char *slash = strchr(p, '/');
        if (!slash) return NULL;
        p = slash + 1;
        while (*p == '/') p++;
    }
    return p;
}

// Does hunk side (old when !reverse) match lines at pos, skipping fuzz
// context lines at each end?
static int matchesAt(const Lines *file, const Hunk *h, int reverse, long pos, int skipHead, int skipTail) {
    size_t k = 0, seen = 0, oldLines = 0;
    char removed = reverse ? '+' : '-';
    for (size_t j = 0; j < h->count; j++) if (h->kind[j] == ' ' || h->kind[j] == removed) oldLines++;
    for (size_t j = 0; j < h->count; j++) {
        char c = h->kind[j];
        if (c != ' ' && c != removed) continue;
        size_t idx = seen++;
        if (idx < (size_t)skipHead || idx >= oldLines - (size_t)skipTail) continue;
        long at = pos + (long)(idx - (size_t)skipHead);
        if (at < 0 || (size_t)at >= file->count) return 0;
        const Line *a = &file->v[at], *b = &h->text[j];
        if (a->n != b->n || memcmp(a->s, b->s, a->n)) {
            // Tolerate CRLF files patched by an LF diff.
            if (!(a->n == b->n + 1 && a->s[a->n - 1] == '\r' && !memcmp(a->s, b->s, b->n))) return 0;
        }
        k++;
    }
    (void)k;
    return 1;
}

static long leadingContext(const Hunk *h) { long n = 0; for (size_t j = 0; j < h->count && h->kind[j] == ' '; j++) n++; return n; }
static long trailingContext(const Hunk *h) { long n = 0; for (size_t j = h->count; j > 0 && h->kind[j - 1] == ' '; j--) n++; return n; }

// Where the hunk applies: the file index of its first compared old-side
// line, or -1. With fuzz, *head/*tail outer context lines were not compared
// (the file keeps its own lines there).
static long locate(const Lines *file, const Hunk *h, int reverse, long minPos, int *fuzzUsed, int *headOut, int *tailOut) {
    long start = (reverse ? h->newStart : h->oldStart) - 1;
    long oldCount = reverse ? h->newCount : h->oldCount;
    if (oldCount == 0) start++; // "-5,0": insert after line 5
    if (start < 0) start = 0;
    long lead = leadingContext(h), trail = trailingContext(h);
    for (int fuzz = 0; fuzz <= 2; fuzz++) {
        int head = (int)(fuzz < lead ? fuzz : lead), tail = (int)(fuzz < trail ? fuzz : trail);
        if (fuzz && !head && !tail) continue;
        long size = oldCount - head - tail;
        long maxPos = (long)file->count - size;
        for (long d = 0; ; d++) {
            long a = start + head + d, b = start + head - d;
            long found = -1;
            int any = 0;
            if (a >= minPos && a <= maxPos) { any = 1; if (matchesAt(file, h, reverse, a, head, tail)) found = a; }
            if (found < 0 && d && b >= minPos && b <= maxPos) { any = 1; if (matchesAt(file, h, reverse, b, head, tail)) found = b; }
            if (found >= 0) { *fuzzUsed = fuzz; *headOut = head; *tailOut = tail; return found; }
            if (!any && a > maxPos && b < minPos) break;
        }
    }
    return -1;
}

static int writeRej(const char *path, FilePatch *fp, char *failed, BerrryToolIO *io) {
    char rej[PATH_MAX];
    snprintf(rej, sizeof rej, "%s.rej", path);
    FILE *f = fopen(rej, "w");
    if (!f) { fprintf(io->err, "patch: cannot write %s: %s\n", rej, strerror(errno)); return 0; }
    fprintf(f, "--- %s\n+++ %s\n", fp->oldName ? fp->oldName : "/dev/null", fp->newName ? fp->newName : "/dev/null");
    for (size_t j = 0; j < fp->count; j++) if (failed[j]) {
        Hunk *h = &fp->hunks[j];
        fprintf(f, "%s\n", h->header);
        for (size_t k = 0; k < h->count; k++) { fputc(h->kind[k], f); fwrite(h->text[k].s, 1, h->text[k].n, f); fputc('\n', f); }
    }
    fclose(f);
    return 1;
}

static int mkdirs(const char *path) {
    char buf[PATH_MAX];
    snprintf(buf, sizeof buf, "%s", path);
    for (char *p = buf + 1; *p; p++) if (*p == '/') {
        *p = 0;
        if (mkdir(buf, 0755) && errno != EEXIST) return 0;
        *p = '/';
    }
    return 1;
}

static int writeLines(const char *path, Line *v, size_t count, int lastNewline, mode_t mode, BerrryToolIO *io) {
    char tmp[PATH_MAX];
    if (!mkdirs(path)) { fprintf(io->err, "patch: cannot create directories for %s: %s\n", path, strerror(errno)); return 0; }
    snprintf(tmp, sizeof tmp, "%s.patchXXXXXX", path);
    int fd = mkstemp(tmp);
    if (fd < 0) { fprintf(io->err, "patch: cannot write %s: %s\n", path, strerror(errno)); return 0; }
    FILE *f = fdopen(fd, "wb");
    if (!f) { close(fd); unlink(tmp); return 0; }
    for (size_t i = 0; i < count; i++) {
        fwrite(v[i].s, 1, v[i].n, f);
        if (i + 1 < count || lastNewline) fputc('\n', f);
    }
    int ok = !ferror(f);
    ok = (fclose(f) == 0) && ok;
    if (ok) chmod(tmp, mode);
    if (!ok || rename(tmp, path)) {
        fprintf(io->err, "patch: cannot write %s: %s\n", path, strerror(errno));
        unlink(tmp); return 0;
    }
    return 1;
}

typedef struct {
    int strip, reverse, dryRun, forward, silent, verbose;
    const char *target, *output;
} Options;

// Apply one file's hunks. Returns 0 ok, 1 hunks failed/skipped, 2 trouble.
static int applyFile(FilePatch *fp, Options *o, BerrryToolIO *io) {
    int reverse = o->reverse;
    int creates = reverse ? fp->newNull : fp->oldNull;
    int deletes = reverse ? fp->oldNull : fp->newNull;
    const char *oldN = reverse ? fp->newName : fp->oldName, *newN = reverse ? fp->oldName : fp->newName;
    if (fp->binary) { fprintf(io->err, "patch: %s: binary patches are not supported\n", newN ? newN : oldN ? oldN : "?"); return 1; }
    if (fp->rename && fp->count) { fprintf(io->err, "patch: %s: renames are not supported\n", oldN ? oldN : "?"); return 1; }
    if (!fp->count && !creates && !deletes) return 0; // mode-only change
    const char *path = o->target;
    int strip = o->strip;
    // No -p: a git diff (a/ b/ names) means -p1, like GNU patch; otherwise
    // the name as written if it exists, else its basename.
    if (strip < 0) {
        int gitStyle = fp->git || ((!oldN || !strncmp(oldN, "a/", 2)) && (!newN || !strncmp(newN, "b/", 2)) && (oldN || newN));
        if (gitStyle) strip = 1;
        else if ((oldN && exists(oldN)) || (newN && exists(newN))) strip = 0;
    }
    const char *a = oldN ? stripPath(oldN, strip) : NULL, *b = newN ? stripPath(newN, strip) : NULL;
    if (!path) {
        if (creates) path = b;
        else if (exists(a)) path = a;
        else if (exists(b)) path = b;
        else path = a ? a : b;
    }
    if (!path || !*path) {
        fprintf(io->err, "patch: cannot find a file name in the patch (try -p%d or give FILE)\n", o->strip > 0 ? o->strip - 1 : 0);
        return 2;
    }

    size_t len = 0;
    char *buf = NULL;
    struct stat st;
    mode_t mode = 0644;
    int present = stat(path, &st) == 0;
    if (present) mode = st.st_mode & 07777;
    if (creates && present && st.st_size > 0 && !fp->count) {
        fprintf(io->err, "patch: %s already exists\n", path); return 1;
    }
    if (present) {
        buf = readFile(path, &len);
        if (!buf) { fprintf(io->err, "patch: %s: %s\n", path, strerror(errno)); return 2; }
    } else if (!creates) {
        fprintf(io->err, "patch: can't find file to patch: %s\n", path);
        return 1;
    }
    Lines file;
    if (!splitLines(buf ? buf : (char *)"", buf ? len : 0, &file)) { free(buf); return 2; }
    if (!present) file.lastNewline = 1;
    if (!o->silent) fprintf(io->out, "%s file %s\n", o->dryRun ? "checking" : "patching", o->output ? o->output : path);

    // Already applied? Only when the first hunk fails forward.
    int dummy, dh, dt;
    if (fp->count && locate(&file, &fp->hunks[0], reverse, 0, &dummy, &dh, &dt) < 0) {
        int all = 1; long min = 0;
        for (size_t j = 0; j < fp->count && all; j++) {
            long at = locate(&file, &fp->hunks[j], !reverse, min, &dummy, &dh, &dt);
            if (at < 0) all = 0; else min = at;
        }
        if (all && !(creates && !present)) {
            fprintf(io->out, "Reversed (or previously applied) patch detected!  Skipping patch.\n");
            fprintf(io->out, "%zu out of %zu hunk%s ignored\n", fp->count, fp->count, fp->count == 1 ? "" : "s");
            free(file.v); free(buf);
            return 1;
        }
    }

    Line *res = NULL; size_t resCount = 0, resCap = 0;
    char *failed = calloc(fp->count + 1, 1);
    long copied = 0, failures = 0, delta = 0;
    int lastNewline = file.lastNewline;
    char added = reverse ? '-' : '+', removed = reverse ? '+' : '-';
    for (size_t j = 0; j < fp->count; j++) {
        Hunk *h = &fp->hunks[j];
        int fuzz = 0, head = 0, tail = 0;
        long at = locate(&file, h, reverse, copied, &fuzz, &head, &tail);
        if (at < 0) {
            failed[j] = 1; failures++;
            fprintf(io->out, "Hunk #%zu FAILED at %ld.\n", j + 1, (reverse ? h->newStart : h->oldStart) + delta);
            continue;
        }
        while (copied < at) {
            res = grow(res, &resCap, resCount + 1, sizeof *res);
            res[resCount++] = file.v[copied++];
        }
        size_t oldLines = 0, oldIndex = 0;
        for (size_t k = 0; k < h->count; k++) if (h->kind[k] != added) oldLines++;
        for (size_t k = 0; k < h->count; k++) {
            char c = h->kind[k];
            if (c != added) {
                size_t idx = oldIndex++;
                // Outer context fuzz skipped: the file's own lines stay.
                if (idx < (size_t)head || idx >= oldLines - (size_t)tail) continue;
            }
            if (c == ' ') {
                res = grow(res, &resCap, resCount + 1, sizeof *res);
                res[resCount++] = file.v[copied++];
            } else if (c == removed) copied++;
            else { res = grow(res, &resCap, resCount + 1, sizeof *res); res[resCount++] = h->text[k]; }
        }
        at -= head; // for the report: where the hunk's first line went
        // The hunk touched the end of the file: its newline marker rules.
        if (copied >= (long)file.count) lastNewline = !(reverse ? h->noNewlineOld : h->noNewlineNew);
        long expected = (reverse ? h->newStart : h->oldStart) - 1 + (h->oldCount ? 0 : 1);
        long offset = at - (expected < 0 ? 0 : expected);
        if (!o->silent && (offset || fuzz)) {
            fprintf(io->out, "Hunk #%zu succeeded at %ld", j + 1, at + 1);
            if (fuzz) fprintf(io->out, " with fuzz %d", fuzz);
            if (offset) fprintf(io->out, " (offset %ld line%s)", offset, labs(offset) == 1 ? "" : "s");
            fprintf(io->out, ".\n");
        }
        delta = offset;
    }
    while (copied < (long)file.count) {
        res = grow(res, &resCap, resCount + 1, sizeof *res);
        res[resCount++] = file.v[copied++];
    }
    int status = failures ? 1 : 0;
    if (failures) fprintf(io->out, "%ld out of %zu hunk%s FAILED%s\n", failures, fp->count, fp->count == 1 ? "" : "s",
                          o->dryRun ? "" : " -- saving rejects to file");
    if (!o->dryRun) {
        if (failures) {
            char rejPath[PATH_MAX]; snprintf(rejPath, sizeof rejPath, "%s", o->output ? o->output : path);
            writeRej(rejPath, fp, failed, io);
        }
        const char *dest = o->output ? o->output : path;
        if (deletes && !failures && resCount == 0) {
            if (!o->output && unlink(path)) { fprintf(io->err, "patch: cannot remove %s: %s\n", path, strerror(errno)); status = 2; }
        } else if (!writeLines(dest, res, resCount, resCount ? lastNewline : 1, mode, io)) status = 2;
    }
    free(res); free(failed); free(file.v); free(buf);
    return status;
}

static void patchUsage(FILE *f) {
    fputs("usage: patch [options] [FILE [PATCHFILE]]\n"
          "Apply a unified diff (diff -u, git diff) read from PATCHFILE, -i, or stdin.\n"
          "  -pN, --strip=N   strip N leading path components (default: 1 for git diffs,\n"
          "                   else the name as written if it exists, else its basename)\n"
          "  -R, --reverse    undo the patch\n"
          "      --dry-run    check only; change no files\n"
          "  -N, --forward    skip patches that look already applied (always on)\n"
          "  -i, --input=F    read the patch from F\n"
          "  -d, --directory=D  change to D first\n"
          "  -o, --output=F   write the result to F (one file only)\n"
          "  -s, --silent     print only errors\n"
          "  -f, -t, -E, -u, -b, --no-backup-if-mismatch  accepted, no effect\n"
          "Failed hunks are saved to FILE.rej. Exit: 0 applied, 1 hunks failed, 2 trouble.\n"
          "In a git checkout `git apply PATCHFILE` works too (lg2; no options).\n", f);
}

int berrry_tool_patch(int argc, char **argv, BerrryToolIO *io) {
    Options o = {.strip = -1};
    const char *input = NULL, *dir = NULL;
    const char *pos[2]; int npos = 0;
    for (int i = 1; i < argc; i++) {
        char *a = argv[i];
#define VALUE(longName, shortName) \
        ((!strcmp(a, shortName) || !strcmp(a, longName)) && i + 1 < argc ? argv[++i] : \
         !strncmp(a, longName "=", strlen(longName) + 1) ? a + strlen(longName) + 1 : \
         (!strncmp(a, shortName, 2) && a[2] && strlen(shortName) == 2) ? a + 2 : NULL)
        const char *v;
        if (!strcmp(a, "-h") || !strcmp(a, "--help")) { patchUsage(io->out); return 0; }
        if (a[0] != '-' || !a[1]) { if (npos < 2) pos[npos++] = a; else { fprintf(io->err, "patch: too many arguments\n"); return 2; } continue; }
        if (!strcmp(a, "-R") || !strcmp(a, "--reverse")) o.reverse = 1;
        else if (!strcmp(a, "--dry-run") || !strcmp(a, "-C") || !strcmp(a, "--check")) o.dryRun = 1;
        else if (!strcmp(a, "-N") || !strcmp(a, "--forward")) o.forward = 1;
        else if (!strcmp(a, "-s") || !strcmp(a, "--silent") || !strcmp(a, "--quiet")) o.silent = 1;
        else if (!strcmp(a, "-f") || !strcmp(a, "--force") || !strcmp(a, "-t") || !strcmp(a, "--batch") ||
                 !strcmp(a, "-E") || !strcmp(a, "--remove-empty-files") || !strcmp(a, "-u") || !strcmp(a, "--unified") ||
                 !strcmp(a, "-b") || !strcmp(a, "--backup") || !strcmp(a, "--no-backup-if-mismatch") ||
                 !strcmp(a, "--binary") || !strcmp(a, "-l") || !strcmp(a, "--ignore-whitespace")) {}
        else if (!strncmp(a, "-p", 2) && a[2]) o.strip = atoi(a + 2);
        else if (!strcmp(a, "-p") && i + 1 < argc) o.strip = atoi(argv[++i]);
        else if (!strncmp(a, "--strip=", 8)) o.strip = atoi(a + 8);
        else if ((v = VALUE("--input", "-i"))) input = v;
        else if ((v = VALUE("--directory", "-d"))) dir = v;
        else if ((v = VALUE("--output", "-o"))) o.output = v;
        else { fprintf(io->err, "patch: unknown option %s\n", a); patchUsage(io->err); return 2; }
#undef VALUE
    }
    if (npos >= 1) o.target = pos[0];
    if (npos == 2) input = pos[1];
    size_t len = 0;
    char *buf;
    if (input && strcmp(input, "-")) {
        buf = readFile(input, &len);
        if (!buf) { fprintf(io->err, "patch: %s: %s\n", input, strerror(errno)); return 2; }
    } else {
        if (io->interactive) fprintf(io->err, "patch: reading the patch from the terminal (end with Ctrl-D)\n");
        buf = readAll(io->in, &len);
        if (!buf) return 2;
    }
    if (dir && chdir(dir)) { fprintf(io->err, "patch: %s: %s\n", dir, strerror(errno)); free(buf); return 2; }
    Lines pl;
    if (!splitLines(buf, len, &pl)) { free(buf); return 2; }
    FilePatch *fps = NULL;
    long count = parsePatch(&pl, &fps, io);
    int status = 0;
    if (count < -1) { count = -count - 2; status = 2; }
    else if (count < 0) { free(pl.v); free(buf); return 2; }
    long withHunks = 0;
    for (long k = 0; k < count; k++) if (fps[k].count || fps[k].oldNull || fps[k].newNull || fps[k].binary) withHunks++;
    if (!withHunks && !status) { fprintf(io->err, "patch: **** Only garbage was found in the patch input.\n"); free(pl.v); free(buf); freePatches(fps, (size_t)count); return 2; }
    if (o.output && withHunks > 1) { fprintf(io->err, "patch: -o with a multi-file patch is not supported\n"); status = 2; }
    else for (long k = 0; k < count; k++) {
        if (berrry_tool_cancelled(io)) { status = 130; break; }
        int r = applyFile(&fps[k], &o, io);
        if (r > status) status = r;
    }
    fflush(io->out);
    freePatches(fps, (size_t)count);
    free(pl.v); free(buf);
    return status;
}
