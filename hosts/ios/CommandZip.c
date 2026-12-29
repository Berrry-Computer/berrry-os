// `unzip` and `zip` over zlib (libz.tbd).
//
//   unzip [-l|-v|-t|-p] [-q] [-o|-n] [-j] [-d DIR] ARCHIVE [MEMBER...] [-x PATTERN...]
//   zip [-r] [-q] [-j] [-0..-9] [-x PATTERN...] ARCHIVE PATH...
//
// Stored and deflated entries, Zip64 sizes and offsets when reading;
// encrypted entries are skipped. zip adds to or replaces entries in an
// existing archive (copying the others as they are) and writes a temporary
// file that replaces the archive at the end. Extraction refuses absolute
// names and `..` components, so an archive cannot write outside -d.
#include "CommandDevTools.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <fnmatch.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include <zlib.h>
#ifndef BERRRY_DEVTOOLS_HARNESS
#include "../../tools/ios/vfs/berrry_vfs_redirect.h"
#endif

static uint16_t rd16(const unsigned char *p) { return (uint16_t)(p[0] | p[1] << 8); }
static uint32_t rd32(const unsigned char *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static uint64_t rd64(const unsigned char *p) { return (uint64_t)rd32(p) | (uint64_t)rd32(p + 4) << 32; }
static void wr16(unsigned char *p, uint32_t v) { p[0] = (unsigned char)v; p[1] = (unsigned char)(v >> 8); }
static void wr32(unsigned char *p, uint32_t v) { wr16(p, v); wr16(p + 2, v >> 16); }

typedef struct {
    char *name;
    uint16_t versionMade, flags, method, time, date;
    uint32_t crc, external;
    uint64_t compressed, size, offset;
    unsigned char *central; size_t centralLength; // the raw central record (for zip's copy)
} Entry;

typedef struct { int fd; Entry *entries; size_t count; } Archive;

static void closeArchive(Archive *a) {
    for (size_t i = 0; i < a->count; i++) { free(a->entries[i].name); free(a->entries[i].central); }
    free(a->entries);
    if (a->fd >= 0) close(a->fd);
    a->fd = -1; a->entries = NULL; a->count = 0;
}

static int preadAll(int fd, void *buf, size_t n, off_t at) {
    size_t done = 0;
    while (done < n) {
        ssize_t r = pread(fd, (char *)buf + done, n - done, at + (off_t)done);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return 0;
        done += (size_t)r;
    }
    return 1;
}

// Read the central directory. 0 ok, else a message in why.
static int openArchive(const char *path, Archive *a, const char **why) {
    memset(a, 0, sizeof *a);
    a->fd = open(path, O_RDONLY | O_CLOEXEC);
    if (a->fd < 0) { *why = strerror(errno); return -1; }
    struct stat st;
    if (fstat(a->fd, &st) || st.st_size < 22) { *why = "not a zip archive (too short)"; return -1; }
    size_t tailSize = st.st_size < 65557 ? (size_t)st.st_size : 65557;
    unsigned char *tail = malloc(tailSize);
    if (!tail || !preadAll(a->fd, tail, tailSize, st.st_size - (off_t)tailSize)) { free(tail); *why = "cannot read"; return -1; }
    long eocd = -1;
    for (long i = (long)tailSize - 22; i >= 0; i--) if (rd32(tail + i) == 0x06054b50) { eocd = i; break; }
    if (eocd < 0) { free(tail); *why = "not a zip archive (no end of central directory)"; return -1; }
    uint64_t count = rd16(tail + eocd + 10), cdSize = rd32(tail + eocd + 12), cdOffset = rd32(tail + eocd + 16);
    off_t eocdAt = st.st_size - (off_t)tailSize + eocd;
    if ((count == 0xFFFF || cdSize == 0xFFFFFFFF || cdOffset == 0xFFFFFFFF) && eocd >= 20 &&
        rd32(tail + eocd - 20) == 0x07064b50) {
        uint64_t z64At = rd64(tail + eocd - 20 + 8);
        unsigned char z[56];
        if (!preadAll(a->fd, z, sizeof z, (off_t)z64At) || rd32(z) != 0x06064b50) { free(tail); *why = "bad Zip64 directory"; return -1; }
        count = rd64(z + 32); cdSize = rd64(z + 40); cdOffset = rd64(z + 48);
        eocdAt = (off_t)z64At;
    }
    free(tail);
    // Prepended data (self-extractors): shift by what lies before.
    off_t shift = eocdAt - (off_t)(cdOffset + cdSize);
    if (shift < 0) shift = 0;
    if (cdSize > (uint64_t)st.st_size || count > cdSize / 46 + 1) { *why = "corrupt central directory"; return -1; }
    unsigned char *cd = malloc(cdSize ? cdSize : 1);
    if (!cd || !preadAll(a->fd, cd, cdSize, (off_t)cdOffset + shift)) { free(cd); *why = "cannot read the central directory"; return -1; }
    a->entries = calloc(count ? count : 1, sizeof *a->entries);
    if (!a->entries) { free(cd); *why = "out of memory"; return -1; }
    size_t p = 0;
    for (uint64_t i = 0; i < count; i++) {
        if (p + 46 > cdSize || rd32(cd + p) != 0x02014b50) { free(cd); *why = "corrupt central directory"; return -1; }
        unsigned char *e = cd + p;
        uint16_t nameLen = rd16(e + 28), extraLen = rd16(e + 30), commentLen = rd16(e + 32);
        if (p + 46 + nameLen + extraLen + commentLen > cdSize) { free(cd); *why = "corrupt central directory"; return -1; }
        Entry *en = &a->entries[a->count++];
        en->versionMade = rd16(e + 4); en->flags = rd16(e + 8); en->method = rd16(e + 10);
        en->time = rd16(e + 12); en->date = rd16(e + 14); en->crc = rd32(e + 16);
        en->compressed = rd32(e + 20); en->size = rd32(e + 24); en->offset = rd32(e + 42);
        en->external = rd32(e + 38);
        en->name = strndup((char *)e + 46, nameLen);
        // Zip64 extra: present fields in order size, compressed, offset.
        unsigned char *x = e + 46 + nameLen, *xe = x + extraLen;
        while (x + 4 <= xe) {
            uint16_t id = rd16(x), len = rd16(x + 2);
            if (x + 4 + len > xe) break;
            if (id == 1) {
                unsigned char *f = x + 4, *fe = f + len;
                if (en->size == 0xFFFFFFFF && f + 8 <= fe) { en->size = rd64(f); f += 8; }
                if (en->compressed == 0xFFFFFFFF && f + 8 <= fe) { en->compressed = rd64(f); f += 8; }
                if (en->offset == 0xFFFFFFFF && f + 8 <= fe) { en->offset = rd64(f); f += 8; }
            }
            x += 4 + len;
        }
        en->offset += (uint64_t)shift;
        en->centralLength = 46 + nameLen + extraLen + commentLen;
        en->central = malloc(en->centralLength);
        if (en->central) memcpy(en->central, e, en->centralLength);
        p += en->centralLength;
    }
    free(cd);
    return 0;
}

static time_t dosToTime(uint16_t date, uint16_t time) {
    struct tm tm = {0};
    tm.tm_year = ((date >> 9) & 0x7f) + 80; tm.tm_mon = ((date >> 5) & 0xf) - 1; tm.tm_mday = date & 0x1f;
    tm.tm_hour = (time >> 11) & 0x1f; tm.tm_min = (time >> 5) & 0x3f; tm.tm_sec = (time & 0x1f) * 2;
    tm.tm_isdst = -1;
    return mktime(&tm);
}

static void timeToDos(time_t t, uint16_t *date, uint16_t *time) {
    struct tm tm;
    localtime_r(&t, &tm);
    if (tm.tm_year < 80) { tm.tm_year = 80; tm.tm_mon = 0; tm.tm_mday = 1; tm.tm_hour = tm.tm_min = tm.tm_sec = 0; }
    *date = (uint16_t)(((tm.tm_year - 80) << 9) | ((tm.tm_mon + 1) << 5) | tm.tm_mday);
    *time = (uint16_t)((tm.tm_hour << 11) | (tm.tm_min << 5) | (tm.tm_sec / 2));
}

static int isDirEntry(const Entry *e) { size_t n = strlen(e->name); return n && e->name[n - 1] == '/'; }
static mode_t unixMode(const Entry *e) { return (e->versionMade >> 8) == 3 ? (mode_t)(e->external >> 16) : 0; }

// Stream an entry's data to fd (or only check it when fd < 0). 0 ok.
static int extractData(Archive *a, Entry *e, int out, BerrryToolIO *io, const char **why) {
    unsigned char local[30];
    if (!preadAll(a->fd, local, 30, (off_t)e->offset) || rd32(local) != 0x04034b50) { *why = "bad local header"; return -1; }
    off_t at = (off_t)e->offset + 30 + rd16(local + 26) + rd16(local + 28);
    if (e->flags & 1) { *why = "encrypted (not supported)"; return -1; }
    if (e->method != 0 && e->method != 8) { *why = "unsupported compression method"; return -1; }
    static __thread unsigned char inBuf[65536], outBuf[131072];
    uint64_t left = e->compressed, produced = 0;
    uLong crc = crc32(0, NULL, 0);
    z_stream z; memset(&z, 0, sizeof z);
    if (e->method == 8 && inflateInit2(&z, -MAX_WBITS) != Z_OK) { *why = "zlib init failed"; return -1; }
    int result = 0, ended = 0;
    while (!ended) {
        if (berrry_tool_cancelled(io)) { *why = "cancelled"; result = -1; break; }
        size_t n = left < sizeof inBuf ? (size_t)left : sizeof inBuf;
        if (n && !preadAll(a->fd, inBuf, n, at)) { *why = "truncated archive"; result = -1; break; }
        at += (off_t)n; left -= n;
        if (e->method == 0) {
            crc = crc32(crc, inBuf, (uInt)n); produced += n;
            if (out >= 0 && n && write(out, inBuf, n) != (ssize_t)n) { *why = strerror(errno); result = -1; break; }
            if (!left) ended = 1;
            continue;
        }
        z.next_in = inBuf; z.avail_in = (uInt)n;
        do {
            z.next_out = outBuf; z.avail_out = sizeof outBuf;
            int r = inflate(&z, Z_NO_FLUSH);
            if (r != Z_OK && r != Z_STREAM_END && !(r == Z_BUF_ERROR && !n)) { *why = "corrupt deflate data"; result = -1; ended = 1; break; }
            size_t got = sizeof outBuf - z.avail_out;
            crc = crc32(crc, outBuf, (uInt)got); produced += got;
            if (out >= 0 && got) {
                size_t off = 0;
                while (off < got) {
                    ssize_t w = write(out, outBuf + off, got - off);
                    if (w < 0 && errno == EINTR) continue;
                    if (w <= 0) { *why = strerror(errno); result = -1; ended = 1; break; }
                    off += (size_t)w;
                }
            }
            if (r == Z_STREAM_END) { ended = 1; break; }
            if (!n && !got) { *why = "truncated deflate data"; result = -1; ended = 1; break; }
        } while (z.avail_out == 0 || z.avail_in > 0);
    }
    if (e->method == 8) inflateEnd(&z);
    if (!result && (crc != e->crc || produced != e->size)) { *why = "bad CRC or size"; result = -1; }
    return result;
}

static int matchAny(const char *name, char **patterns, int count) {
    for (int i = 0; i < count; i++) if (!fnmatch(patterns[i], name, 0)) return 1;
    return 0;
}

static int mkdirsFor(const char *path, int includeLast) {
    char buf[PATH_MAX];
    snprintf(buf, sizeof buf, "%s", path);
    size_t n = strlen(buf);
    for (size_t i = 1; i <= n; i++) {
        if (buf[i] == '/' || (includeLast && buf[i] == 0)) {
            char c = buf[i]; buf[i] = 0;
            if (mkdir(buf, 0755) && errno != EEXIST) return 0;
            buf[i] = c;
        }
    }
    return 1;
}

// Archive name -> a safe relative path, or NULL.
static const char *safeName(const char *name, int junk, char *buf, size_t size) {
    while (*name == '/') name++;
    if (junk) { const char *b = strrchr(name, '/'); if (b && b[1]) name = b + 1; }
    if (!*name) return NULL;
    const char *p = name;
    while (*p) {
        const char *slash = strchr(p, '/');
        size_t n = slash ? (size_t)(slash - p) : strlen(p);
        if (n == 2 && p[0] == '.' && p[1] == '.') return NULL;
        if (!slash) break;
        p = slash + 1;
    }
    if (strchr(name, '\\')) {
        // DOS separators: unzip warns and converts.
        snprintf(buf, size, "%s", name);
        for (char *q = buf; *q; q++) if (*q == '\\') *q = '/';
        return strstr(buf, "../") || !strcmp(buf, "..") ? NULL : buf;
    }
    snprintf(buf, size, "%s", name);
    return buf;
}

static void unzipUsage(FILE *f) {
    fputs("usage: unzip [-l|-v|-t|-p] [-q] [-o|-n] [-j] [-d DIR] ARCHIVE [MEMBER...] [-x PATTERN...]\n"
          "  -l   list the archive          -v  list (same as -l)\n"
          "  -t   test every entry's CRC    -p  extract to stdout\n"
          "  -d D extract into D (created)  -j  junk paths (flat)\n"
          "  -o   overwrite existing files  -n  never overwrite (quietly skip)\n"
          "  -q   quiet                     -x  exclude members matching PATTERN\n"
          "MEMBER and -x take shell patterns. Without -o or -n an existing file is\n"
          "skipped with a warning and the exit status is 1 (no prompt).\n", f);
}

int berrry_tool_unzip(int argc, char **argv, BerrryToolIO *io) {
    int list = 0, test = 0, toStdout = 0, quiet = 0, overwrite = 0, never = 0, junk = 0;
    const char *dir = NULL, *archive = NULL;
    char **members = calloc((size_t)argc, sizeof *members), **excludes = calloc((size_t)argc, sizeof *excludes);
    int nm = 0, nx = 0, inExclude = 0;
    if (!members || !excludes) return 2;
    int status = 0;
    for (int i = 1; i < argc; i++) {
        char *a = argv[i];
        if (!strcmp(a, "-h") || !strcmp(a, "--help")) { unzipUsage(io->out); goto done; }
        if (a[0] == '-' && a[1] && !inExclude) {
            if (!strcmp(a, "-x")) { inExclude = 1; continue; }
            if (!strcmp(a, "-d")) { if (i + 1 >= argc) { unzipUsage(io->err); status = 10; goto done; } dir = argv[++i]; continue; }
            for (char *c = a + 1; *c; c++) switch (*c) {
                case 'l': case 'v': case 'Z': list = 1; break;
                case 't': test = 1; break;
                case 'p': toStdout = 1; quiet = 2; break;
                case 'q': quiet++; break;
                case 'o': overwrite = 1; break;
                case 'n': never = 1; break;
                case 'j': junk = 1; break;
                case 'a': case 'b': case 'C': case 'L': case 'X': case 'K': case 'D': break;
                case 'd': if (c[1]) { dir = c + 1; c += strlen(c) - 1; } else if (i + 1 < argc) dir = argv[++i]; break;
                default: fprintf(io->err, "unzip: unknown option -%c\n", *c); unzipUsage(io->err); status = 10; goto done;
            }
            continue;
        }
        if (inExclude && a[0] == '-' && a[1]) { inExclude = 0; i--; continue; }
        if (inExclude) excludes[nx++] = a;
        else if (!archive) archive = a;
        else members[nm++] = a;
    }
    if (!archive) { unzipUsage(io->err); status = 10; goto done; }
    Archive ar;
    const char *why = NULL;
    char path[PATH_MAX];
    if (openArchive(archive, &ar, &why)) {
        // `unzip x` also tries x.zip
        snprintf(path, sizeof path, "%s.zip", archive);
        closeArchive(&ar);
        if (openArchive(path, &ar, &why)) {
            fprintf(io->err, "unzip: cannot open %s: %s\n", archive, why);
            closeArchive(&ar); status = 9; goto done;
        }
        archive = path;
    }
    if (!quiet && !toStdout) fprintf(io->out, "Archive:  %s\n", archive);
    if (list) {
        fprintf(io->out, "  Length      Date    Time    Name\n---------  ---------- -----   ----\n");
        uint64_t total = 0; size_t shown = 0;
        for (size_t i = 0; i < ar.count; i++) {
            Entry *e = &ar.entries[i];
            if ((nm && !matchAny(e->name, members, nm)) || matchAny(e->name, excludes, nx)) continue;
            fprintf(io->out, "%9llu  %04d-%02d-%02d %02d:%02d   %s\n", (unsigned long long)e->size,
                    ((e->date >> 9) & 0x7f) + 1980, (e->date >> 5) & 0xf, e->date & 0x1f,
                    (e->time >> 11) & 0x1f, (e->time >> 5) & 0x3f, e->name);
            total += e->size; shown++;
        }
        fprintf(io->out, "---------                     -------\n%9llu                     %zu file%s\n",
                (unsigned long long)total, shown, shown == 1 ? "" : "s");
        closeArchive(&ar); goto done;
    }
    if (dir && !test && !toStdout && !mkdirsFor(dir, 1)) {
        fprintf(io->err, "unzip: cannot create %s: %s\n", dir, strerror(errno)); closeArchive(&ar); status = 3; goto done;
    }
    size_t bad = 0, matched = 0;
    for (size_t i = 0; i < ar.count; i++) {
        if (berrry_tool_cancelled(io)) { status = 130; break; }
        Entry *e = &ar.entries[i];
        if ((nm && !matchAny(e->name, members, nm)) || matchAny(e->name, excludes, nx)) continue;
        matched++;
        if (test) {
            if (isDirEntry(e)) continue;
            if (extractData(&ar, e, -1, io, &why)) { fprintf(io->out, "    testing: %-40s  %s\n", e->name, why); bad++; }
            else if (!quiet) fprintf(io->out, "    testing: %-40s  OK\n", e->name);
            continue;
        }
        if (toStdout) {
            if (isDirEntry(e)) continue;
            fflush(io->out);
            if (extractData(&ar, e, fileno(io->out), io, &why)) { fprintf(io->err, "unzip: %s: %s\n", e->name, why); bad++; }
            continue;
        }
        char safe[PATH_MAX];
        const char *rel = safeName(e->name, junk, safe, sizeof safe);
        if (!rel) { fprintf(io->err, "unzip: skipping %s: unsafe path\n", e->name); bad++; continue; }
        snprintf(path, sizeof path, "%s%s%s", dir ? dir : "", dir ? "/" : "", rel);
        if (isDirEntry(e)) {
            if (junk) continue;
            if (!mkdirsFor(path, 1)) { fprintf(io->err, "unzip: cannot create %s: %s\n", path, strerror(errno)); bad++; }
            else if (quiet < 1) fprintf(io->out, "   creating: %s\n", path);
            continue;
        }
        struct stat st;
        if (lstat(path, &st) == 0) {
            if (never) continue;
            if (!overwrite) {
                fprintf(io->err, "unzip: %s exists, skipped (use -o to overwrite, -n to skip quietly)\n", path);
                if (status < 1) status = 1;
                continue;
            }
            if (S_ISLNK(st.st_mode) || !S_ISREG(st.st_mode)) unlink(path);
        }
        if (!mkdirsFor(path, 0)) { fprintf(io->err, "unzip: cannot create directories for %s: %s\n", path, strerror(errno)); bad++; continue; }
        mode_t mode = unixMode(e);
        if (S_ISLNK(mode)) {
            // A symlink's data is its target: allowed only inside the tree.
            char target[PATH_MAX]; memset(target, 0, sizeof target);
            int fds[2];
            if (e->size >= sizeof target || pipe(fds)) { bad++; continue; }
            int r = extractData(&ar, e, fds[1], io, &why);
            close(fds[1]);
            ssize_t got = r ? -1 : read(fds[0], target, sizeof target - 1);
            close(fds[0]);
            char check[PATH_MAX];
            if (got <= 0 || target[0] == '/' || !safeName(target, 0, check, sizeof check)) {
                fprintf(io->err, "unzip: skipping symlink %s -> %s\n", e->name, got > 0 ? target : "?"); bad++; continue;
            }
            unlink(path);
            if (symlink(target, path)) { fprintf(io->err, "unzip: %s: %s\n", path, strerror(errno)); bad++; continue; }
            if (quiet < 1) fprintf(io->out, "    linking: %s -> %s\n", path, target);
            continue;
        }
        int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
        if (fd < 0) { fprintf(io->err, "unzip: cannot create %s: %s\n", path, strerror(errno)); bad++; continue; }
        if (quiet < 1) fprintf(io->out, "  %s: %s\n", e->method == 8 ? "inflating" : "extracting", path);
        int r = extractData(&ar, e, fd, io, &why);
        if (mode & 0777) fchmod(fd, mode & 0777);
        close(fd);
        if (r) { fprintf(io->err, "unzip: %s: %s\n", path, why); bad++; continue; }
        time_t t = dosToTime(e->date, e->time);
        struct timeval tv[2] = {{t, 0}, {t, 0}};
        utimes(path, tv);
    }
    if (test && !bad && !quiet) fprintf(io->out, "No errors detected in compressed data of %s.\n", archive);
    if (nm && !matched) { fprintf(io->err, "unzip: no members match\n"); if (status < 11) status = 11; }
    closeArchive(&ar);
    if (bad && status < 2) status = 2;
done:
    fflush(io->out);
    free(members); free(excludes);
    return status;
}

#pragma mark zip

typedef struct {
    FILE *out; uint64_t offset;
    unsigned char *central; size_t centralLength, centralCap;
    size_t count;
    int level, quiet;
    BerrryToolIO *io;
    char **names; size_t nameCount, nameCap; // names added this run
} Writer;

static int putBytes(Writer *w, const void *p, size_t n) {
    if (n && fwrite(p, 1, n, w->out) != n) return 0;
    w->offset += n;
    return 1;
}

static int addCentral(Writer *w, const unsigned char *rec, size_t n) {
    if (w->centralLength + n > w->centralCap) {
        size_t c = w->centralCap ? w->centralCap * 2 : 65536;
        while (c < w->centralLength + n) c *= 2;
        unsigned char *p = realloc(w->central, c);
        if (!p) return 0;
        w->central = p; w->centralCap = c;
    }
    memcpy(w->central + w->centralLength, rec, n);
    w->centralLength += n; w->count++;
    return 1;
}

static int rememberName(Writer *w, const char *name) {
    if (w->nameCount == w->nameCap) {
        size_t c = w->nameCap ? w->nameCap * 2 : 64;
        char **p = realloc(w->names, c * sizeof *p);
        if (!p) return 0;
        w->names = p; w->nameCap = c;
    }
    w->names[w->nameCount++] = strdup(name);
    return 1;
}

static int seen(Writer *w, const char *name) {
    for (size_t i = 0; i < w->nameCount; i++) if (!strcmp(w->names[i], name)) return 1;
    return 0;
}

// One file or directory entry. 0 ok.
static int addEntry(Writer *w, const char *path, const char *name, const struct stat *st) {
    int dir = S_ISDIR(st->st_mode);
    if (!dir && st->st_size > 0xFFFFFFF0LL) { fprintf(w->io->err, "zip: %s: files over 4 GB are not supported\n", path); return -1; }
    if (w->count >= 0xFFFF || w->offset > 0xFFFFFFF0ULL) { fprintf(w->io->err, "zip: archive too large (no Zip64 writing)\n"); return -1; }
    if (seen(w, name)) return 0;
    rememberName(w, name);
    size_t nameLen = strlen(name);
    uint16_t date, time; timeToDos(st->st_mtime, &date, &time);
    uint16_t method = dir || w->level == 0 ? 0 : 8;
    unsigned char local[30] = {0};
    wr32(local, 0x04034b50); wr16(local + 4, 20); wr16(local + 6, 0x0800 /* UTF-8 names */);
    wr16(local + 8, method); wr16(local + 10, time); wr16(local + 12, date);
    wr16(local + 26, (uint32_t)nameLen);
    uint64_t headerAt = w->offset;
    if (!putBytes(w, local, 30) || !putBytes(w, name, nameLen)) return -1;
    uLong crc = crc32(0, NULL, 0);
    uint64_t compressed = 0, size = 0;
    if (!dir) {
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        if (fd < 0) { fprintf(w->io->err, "zip: %s: %s\n", path, strerror(errno)); return -1; }
        static __thread unsigned char inBuf[65536], outBuf[65536];
        z_stream z; memset(&z, 0, sizeof z);
        if (method == 8 && deflateInit2(&z, w->level, Z_DEFLATED, -MAX_WBITS, 8, Z_DEFAULT_STRATEGY) != Z_OK) { close(fd); return -1; }
        int ok = 1, flush = Z_NO_FLUSH;
        while (ok && flush != Z_FINISH) {
            if (berrry_tool_cancelled(w->io)) { ok = 0; break; }
            ssize_t n = read(fd, inBuf, sizeof inBuf);
            if (n < 0 && errno == EINTR) continue;
            if (n < 0) { fprintf(w->io->err, "zip: %s: %s\n", path, strerror(errno)); ok = 0; break; }
            if (n == 0) flush = Z_FINISH;
            crc = crc32(crc, inBuf, (uInt)n); size += (uint64_t)n;
            if (method == 0) { ok = putBytes(w, inBuf, (size_t)n); compressed += (uint64_t)n; continue; }
            z.next_in = inBuf; z.avail_in = (uInt)n;
            do {
                z.next_out = outBuf; z.avail_out = sizeof outBuf;
                deflate(&z, flush);
                size_t got = sizeof outBuf - z.avail_out;
                ok = putBytes(w, outBuf, got); compressed += got;
            } while (ok && z.avail_out == 0);
        }
        if (method == 8) deflateEnd(&z);
        close(fd);
        if (!ok) return -1;
    }
    // Fill in CRC and sizes.
    unsigned char sizes[12];
    wr32(sizes, (uint32_t)crc); wr32(sizes + 4, (uint32_t)compressed); wr32(sizes + 8, (uint32_t)size);
    fflush(w->out);
    if (pwrite(fileno(w->out), sizes, 12, (off_t)headerAt + 14) != 12) return -1;
    unsigned char rec[46] = {0};
    wr32(rec, 0x02014b50); wr16(rec + 4, 3 << 8 | 20); wr16(rec + 6, 20); wr16(rec + 8, 0x0800);
    wr16(rec + 10, method); wr16(rec + 12, time); wr16(rec + 14, date);
    wr32(rec + 16, (uint32_t)crc); wr32(rec + 20, (uint32_t)compressed); wr32(rec + 24, (uint32_t)size);
    wr16(rec + 28, (uint32_t)nameLen);
    wr32(rec + 38, ((uint32_t)st->st_mode & 0xFFFF) << 16 | (dir ? 0x10 : 0));
    wr32(rec + 42, (uint32_t)headerAt);
    unsigned char *full = malloc(46 + nameLen);
    if (!full) return -1;
    memcpy(full, rec, 46); memcpy(full + 46, name, nameLen);
    int ok = addCentral(w, full, 46 + nameLen);
    free(full);
    if (!w->quiet) {
        if (dir || method == 0) fprintf(w->io->out, "  adding: %s (stored 0%%)\n", name);
        else fprintf(w->io->out, "  adding: %s (deflated %d%%)\n", name, size ? (int)(100 - (compressed * 100 + size / 2) / size) : 0);
    }
    return ok ? 0 : -1;
}

static int walk(Writer *w, const char *path, const char *name, int recurse, int junk, char **ex, int nx) {
    if (berrry_tool_cancelled(w->io)) return -1;
    if (matchAny(name, ex, nx) || matchAny(path, ex, nx)) return 0;
    struct stat st;
    if (stat(path, &st)) { fprintf(w->io->err, "zip warning: name not matched: %s\n", path); return 1; }
    if (!S_ISDIR(st.st_mode)) return addEntry(w, path, name, &st) ? 1 : 0;
    if (!recurse) { fprintf(w->io->err, "zip warning: %s is a directory (use -r)\n", path); return 1; }
    char dirName[PATH_MAX];
    snprintf(dirName, sizeof dirName, "%s/", name);
    int result = 0;
    if (!junk && strcmp(name, ".") && *name && addEntry(w, path, dirName, &st)) result = 1;
    DIR *d = opendir(path);
    if (!d) { fprintf(w->io->err, "zip: %s: %s\n", path, strerror(errno)); return 1; }
    struct dirent *de;
    char **kids = NULL; size_t nk = 0, ck = 0;
    while ((de = readdir(d))) {
        if (!strcmp(de->d_name, ".") || !strcmp(de->d_name, "..")) continue;
        if (nk == ck) { ck = ck ? ck * 2 : 32; kids = realloc(kids, ck * sizeof *kids); }
        kids[nk++] = strdup(de->d_name);
    }
    closedir(d);
    for (size_t i = 0; i < nk; i++) for (size_t j = i + 1; j < nk; j++) if (strcmp(kids[i], kids[j]) > 0) { char *t = kids[i]; kids[i] = kids[j]; kids[j] = t; }
    for (size_t i = 0; i < nk; i++) {
        char childPath[PATH_MAX], childName[PATH_MAX];
        snprintf(childPath, sizeof childPath, "%s/%s", path, kids[i]);
        if (junk) snprintf(childName, sizeof childName, "%s", kids[i]);
        else if (!strcmp(name, ".") || !*name) snprintf(childName, sizeof childName, "%s", kids[i]);
        else snprintf(childName, sizeof childName, "%s/%s", name, kids[i]);
        int r = walk(w, childPath, childName, recurse, junk, ex, nx);
        if (r < 0) { result = -1; break; }
        if (r) result = 1;
    }
    for (size_t i = 0; i < nk; i++) free(kids[i]);
    free(kids);
    return result;
}

static void zipUsage(FILE *f) {
    fputs("usage: zip [-r] [-q] [-j] [-0..-9] [-x PATTERN...] ARCHIVE PATH...\n"
          "  -r     recurse into directories      -j  junk paths (store names only)\n"
          "  -q     quiet                         -0  store only; -1..-9 deflate level (6)\n"
          "  -x P   exclude names matching shell pattern P (until the next option)\n"
          "An existing ARCHIVE keeps its other entries; same-named ones are replaced.\n"
          "Symlinks are followed. No Zip64: entries under 4 GB, at most 65535.\n", f);
}

int berrry_tool_zip(int argc, char **argv, BerrryToolIO *io) {
    int recurse = 0, quiet = 0, junk = 0, level = 6, inExclude = 0;
    const char *archive = NULL;
    char **paths = calloc((size_t)argc, sizeof *paths), **ex = calloc((size_t)argc, sizeof *ex);
    int np = 0, nx = 0;
    if (!paths || !ex) return 2;
    int status = 0;
    for (int i = 1; i < argc; i++) {
        char *a = argv[i];
        if (!strcmp(a, "-h") || !strcmp(a, "--help")) { zipUsage(io->out); goto done; }
        if (a[0] == '-' && a[1] && strcmp(a, "-")) {
            inExclude = 0;
            if (!strcmp(a, "-x")) { inExclude = 1; continue; }
            for (char *c = a + 1; *c; c++) {
                if (*c == 'r' || *c == 'R') recurse = 1;
                else if (*c == 'q') quiet = 1;
                else if (*c == 'j') junk = 1;
                else if (*c >= '0' && *c <= '9') level = *c - '0';
                else if (*c == 'y' || *c == 'X' || *c == 'o' || *c == 'D') {}
                else { fprintf(io->err, "zip: unknown option -%c\n", *c); zipUsage(io->err); status = 16; goto done; }
            }
            continue;
        }
        if (inExclude) ex[nx++] = a;
        else if (!archive) archive = a;
        else paths[np++] = a;
    }
    if (!archive || !np) { zipUsage(io->err); status = 16; goto done; }
    char archivePath[PATH_MAX];
    snprintf(archivePath, sizeof archivePath, "%s%s", archive, strchr(strrchr(archive, '/') ? strrchr(archive, '/') : archive, '.') ? "" : ".zip");
    char tmp[PATH_MAX];
    snprintf(tmp, sizeof tmp, "%s.zipXXXXXX", archivePath);
    int fd = mkstemp(tmp);
    if (fd < 0) { fprintf(io->err, "zip: cannot create %s: %s\n", archivePath, strerror(errno)); status = 15; goto done; }
    Writer w = {.out = fdopen(fd, "w+b"), .level = level, .quiet = quiet, .io = io};
    if (!w.out) { close(fd); unlink(tmp); status = 15; goto done; }
    // New entries first, then the old archive's other entries copied raw.
    struct stat ast;
    int archiveStatSkip = stat(archivePath, &ast) == 0;
    for (int i = 0; i < np && status >= 0; i++) {
        const char *p = paths[i];
        // Never add the archive to itself.
        struct stat pst;
        if (archiveStatSkip && stat(p, &pst) == 0 && pst.st_ino == ast.st_ino && pst.st_dev == ast.st_dev) continue;
        char name[PATH_MAX];
        const char *n = p;
        while (n[0] == '.' && n[1] == '/') n += 2;
        while (*n == '/') n++;
        snprintf(name, sizeof name, "%s", n);
        size_t len = strlen(name);
        while (len > 1 && name[len - 1] == '/') name[--len] = 0;
        if (junk) { const char *b = strrchr(name, '/'); if (b) memmove(name, b + 1, strlen(b + 1) + 1); }
        int r = walk(&w, p, name, recurse, junk, ex, nx);
        if (r < 0) status = -1;
        else if (r && status == 0) status = 12;
    }
    Archive old; const char *why;
    if (status >= 0 && archiveStatSkip && openArchive(archivePath, &old, &why) == 0) {
        for (size_t i = 0; i < old.count && status >= 0; i++) {
            Entry *e = &old.entries[i];
            if (seen(&w, e->name) || !e->central) continue;
            unsigned char local[30];
            if (!preadAll(old.fd, local, 30, (off_t)e->offset) || rd32(local) != 0x04034b50) continue;
            uint64_t length = 30 + rd16(local + 26) + rd16(local + 28) + e->compressed;
            if (e->flags & 8) length += 16; // data descriptor (with signature)
            if (e->compressed >= 0xFFFFFFFF || e->offset >= 0xFFFFFFFF) { fprintf(io->err, "zip: cannot keep Zip64 entry %s\n", e->name); continue; }
            uint64_t newAt = w.offset;
            static __thread unsigned char buf[65536];
            uint64_t done = 0;
            while (done < length) {
                size_t n = length - done < sizeof buf ? (size_t)(length - done) : sizeof buf;
                if (!preadAll(old.fd, buf, n, (off_t)(e->offset + done)) || !putBytes(&w, buf, n)) { status = -1; break; }
                done += n;
            }
            wr32(e->central + 42, (uint32_t)newAt);
            addCentral(&w, e->central, e->centralLength);
        }
        closeArchive(&old);
    } else if (archiveStatSkip && status >= 0) {
        fprintf(io->err, "zip: %s is not a zip archive (%s); replacing it\n", archivePath, why);
    }
    if (status >= 0) {
        unsigned char eocd[22] = {0};
        wr32(eocd, 0x06054b50); wr16(eocd + 8, (uint32_t)w.count); wr16(eocd + 10, (uint32_t)w.count);
        wr32(eocd + 12, (uint32_t)w.centralLength); wr32(eocd + 16, (uint32_t)w.offset);
        if (!putBytes(&w, w.central, w.centralLength) || !putBytes(&w, eocd, 22)) status = -1;
    }
    if (fclose(w.out) && status >= 0) status = -1;
    if (status >= 0 && !w.count) { fprintf(io->err, "zip error: Nothing to do!\n"); status = 12; unlink(tmp); }
    else if (status >= 0) {
        chmod(tmp, 0644);
        if (rename(tmp, archivePath)) { fprintf(io->err, "zip: cannot write %s: %s\n", archivePath, strerror(errno)); status = 15; unlink(tmp); }
    } else { unlink(tmp); status = berrry_tool_cancelled(io) ? 130 : 15; }
    for (size_t i = 0; i < w.nameCount; i++) free(w.names[i]);
    free(w.names); free(w.central);
done:
    fflush(io->out);
    free(paths); free(ex);
    return status;
}
