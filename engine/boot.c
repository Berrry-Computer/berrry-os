/* engine/boot.c -- see boot.h: Normal/Dev mode file, boot guard, last-good
 * commit, the rescue screen's env, and the file helpers its actions use.
 * Plain POSIX: every host builds it unchanged. */
#include "boot.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#ifndef PATH_MAX   /* the bare-metal musl headers leave it out */
#define PATH_MAX 4096
#endif
#include <time.h>
#include <unistd.h>

#include "berrry_host.h"
#include "rescue_js.h"

const char *const berrry_rescue_js = BERRRY_RESCUE_JS;
const char *const berrry_rescue_kernel_js = BERRRY_RESCUE_KERNEL_JS;

int berrry_host_dev_mode(void) {
    const BerrryHost *host = berrry_engine_host();
    return host && host->dev_mode ? (host->dev_mode() ? 1 : 0) : 1;
}

/* Logging what the user types or reads (keys, clipboard, terminal input) is
 * opt-in in every mode: logcat reaches anything with adb or a bug report.
 * BERRRY_VERBOSE_LOGS=1 (or the older BERRRY_TERM_LOG=1; Android maps
 * debug.vibe.term_log onto it). */
int berrry_verbose_logs(void) {
    const char *v = getenv("BERRRY_VERBOSE_LOGS");
    if (v && *v) return strcmp(v, "0") != 0;
    v = getenv("BERRRY_TERM_LOG");
    return v && *v && strcmp(v, "0") != 0;
}

/* ---- small file helpers ---------------------------------------------------- */
static int join(char *out, size_t n, const char *a, const char *b) {
    int w = snprintf(out, n, "%s/%s", a, b);
    return w > 0 && (size_t)w < n;
}

static char *slurp(const char *path, size_t cap) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    char *buf = malloc(cap + 1);
    if (!buf) { fclose(f); return NULL; }
    size_t got = fread(buf, 1, cap, f);
    buf[got] = '\0';
    fclose(f);
    return buf;
}

/* Write via a temp file + rename, so a crash mid-write leaves the old file. */
static int write_atomic(const char *path, const char *text) {
    char tmp[PATH_MAX];
    if (snprintf(tmp, sizeof(tmp), "%s.tmp", path) >= (int)sizeof(tmp)) return -1;
    FILE *f = fopen(tmp, "wb");
    if (!f) return -1;
    size_t n = strlen(text);
    int ok = fwrite(text, 1, n, f) == n;
    ok = (fflush(f) == 0) && ok;
    fsync(fileno(f));
    ok = (fclose(f) == 0) && ok;
    if (!ok || rename(tmp, path) != 0) { unlink(tmp); return -1; }
    return 0;
}

static void mkdirs(const char *path, mode_t mode) {
    char buf[PATH_MAX];
    snprintf(buf, sizeof(buf), "%s", path);
    for (char *p = buf + 1; *p; p++) {
        if (*p != '/') continue;
        *p = '\0';
        mkdir(buf, mode);
        *p = '/';
    }
    mkdir(buf, mode);
}

/* ---- mode file ------------------------------------------------------------- */
const char *berrry_mode_name(int mode) {
    return mode == BERRRY_MODE_NORMAL ? "normal" : mode == BERRRY_MODE_DEV ? "dev" : "unset";
}

int berrry_mode_read(const char *private_dir) {
    char path[PATH_MAX];
    if (!private_dir || !join(path, sizeof(path), private_dir, "mode")) return BERRRY_MODE_UNSET;
    char *s = slurp(path, 64);
    if (!s) return BERRRY_MODE_UNSET;
    int mode = BERRRY_MODE_UNSET;
    if (!strncmp(s, "normal", 6)) mode = BERRRY_MODE_NORMAL;
    else if (!strncmp(s, "dev", 3)) mode = BERRRY_MODE_DEV;
    free(s);
    return mode;
}

int berrry_mode_write(const char *private_dir, int mode) {
    char path[PATH_MAX];
    if (!private_dir || (mode != BERRRY_MODE_NORMAL && mode != BERRRY_MODE_DEV)) return -1;
    mkdirs(private_dir, 0700);
    if (!join(path, sizeof(path), private_dir, "mode")) return -1;
    char text[16];
    snprintf(text, sizeof(text), "%s\n", berrry_mode_name(mode));
    return write_atomic(path, text);
}

/* ---- boot guard ------------------------------------------------------------ */
#define MAX_STARTS 16

typedef struct {
    long long starts[MAX_STARTS];
    int nstarts;
    char good[48];
    long long good_s;
    char good_repo[512];
} GuardFile;

static void guard_load(const char *private_dir, GuardFile *g) {
    memset(g, 0, sizeof(*g));
    char path[PATH_MAX];
    if (!join(path, sizeof(path), private_dir, "boot-guard")) return;
    char *s = slurp(path, 8192);
    if (!s) return;
    char *save = NULL;
    for (char *line = strtok_r(s, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        if (!strncmp(line, "start ", 6)) {
            if (g->nstarts < MAX_STARTS) g->starts[g->nstarts++] = atoll(line + 6);
        } else if (!strncmp(line, "good ", 5)) {
            char sha[48] = "", repo[512] = "";
            long long t = 0;
            if (sscanf(line + 5, "%47s %lld %511[^\n]", sha, &t, repo) >= 2) {
                snprintf(g->good, sizeof(g->good), "%s", sha);
                g->good_s = t;
                snprintf(g->good_repo, sizeof(g->good_repo), "%s", repo);
            }
        }
    }
    free(s);
}

static int guard_save(const char *private_dir, const GuardFile *g) {
    char path[PATH_MAX];
    mkdirs(private_dir, 0700);
    if (!join(path, sizeof(path), private_dir, "boot-guard")) return -1;
    char text[4096];
    size_t o = 0;
    for (int i = 0; i < g->nstarts && o < sizeof(text) - 64; i++)
        o += (size_t)snprintf(text + o, sizeof(text) - o, "start %lld\n", g->starts[i]);
    if (g->good[0] && o < sizeof(text) - 64)
        o += (size_t)snprintf(text + o, sizeof(text) - o, "good %s %lld %s\n", g->good, g->good_s,
                              g->good_repo[0] ? g->good_repo : "-");
    text[o < sizeof(text) ? o : sizeof(text) - 1] = '\0';
    return write_atomic(path, text);
}

static void guard_fill(const GuardFile *g, BerrryBootInfo *out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    out->starts = g->nstarts;
    snprintf(out->last_good, sizeof(out->last_good), "%s", g->good);
    out->last_good_s = g->good_s;
    if (strcmp(g->good_repo, "-") != 0)
        snprintf(out->last_good_repo, sizeof(out->last_good_repo), "%s", g->good_repo);
}

int berrry_boot_read(const char *private_dir, BerrryBootInfo *out) {
    GuardFile g;
    if (!private_dir) { if (out) memset(out, 0, sizeof(*out)); return 0; }
    guard_load(private_dir, &g);
    guard_fill(&g, out);
    return 1;
}

int berrry_boot_begin(const char *private_dir, long long now_s, BerrryBootInfo *out) {
    GuardFile g;
    if (!private_dir) { if (out) memset(out, 0, sizeof(*out)); return 0; }
    guard_load(private_dir, &g);
    /* Only starts inside the window count; a clock that went backwards
     * (no RTC yet) drops them too rather than trapping the user. */
    int k = 0;
    for (int i = 0; i < g.nstarts; i++)
        if (g.starts[i] <= now_s && now_s - g.starts[i] <= BERRRY_BOOT_WINDOW_S) g.starts[k++] = g.starts[i];
    g.nstarts = k;
    const char *off = getenv("BERRRY_BOOT_GUARD");
    int rescue = g.nstarts >= BERRRY_BOOT_FAILS && !(off && !strcmp(off, "0"));
    if (!rescue) {
        if (g.nstarts == MAX_STARTS) { memmove(g.starts, g.starts + 1, sizeof(g.starts[0]) * (MAX_STARTS - 1)); g.nstarts--; }
        g.starts[g.nstarts++] = now_s;
    }
    guard_save(private_dir, &g);
    guard_fill(&g, out);
    return rescue;
}

void berrry_boot_healthy(const char *private_dir, const char *code_root, long long now_s) {
    GuardFile g;
    if (!private_dir) return;
    guard_load(private_dir, &g);
    g.nstarts = 0;
    char sha[48], repo[512];
    if (code_root && berrry_git_head(code_root, sha, sizeof(sha), repo, sizeof(repo))) {
        snprintf(g.good, sizeof(g.good), "%s", sha);
        snprintf(g.good_repo, sizeof(g.good_repo), "%s", repo);
        g.good_s = now_s;
    }
    guard_save(private_dir, &g);
}

void berrry_boot_clear(const char *private_dir) {
    GuardFile g;
    if (!private_dir) return;
    guard_load(private_dir, &g);
    g.nstarts = 0;
    guard_save(private_dir, &g);
}

int berrry_boot_healthy_ms(void) {
    const char *v = getenv("BERRRY_BOOT_HEALTHY_MS");
    int ms = v ? atoi(v) : 0;
    return ms > 0 ? ms : BERRRY_BOOT_HEALTHY_MS;
}

/* ---- git HEAD without git ---------------------------------------------------- */
static int is_sha(const char *s) {
    int n = 0;
    while (isxdigit((unsigned char)s[n])) n++;
    return n == 40;
}

static void chomp(char *s) {
    size_t n = strlen(s);
    while (n && (s[n - 1] == '\n' || s[n - 1] == '\r' || s[n - 1] == ' ')) s[--n] = '\0';
}

/* The sha a ref names, looking in gitdir then the common dir (loose, then
 * packed-refs). */
static int resolve_ref(const char *gitdir, const char *common, const char *ref, char *sha, size_t n) {
    const char *dirs[2] = { gitdir, common };
    for (int d = 0; d < 2; d++) {
        if (!dirs[d] || (d == 1 && !strcmp(dirs[0], dirs[1]))) continue;
        char path[PATH_MAX];
        if (!join(path, sizeof(path), dirs[d], ref)) continue;
        char *s = slurp(path, 128);
        if (s) {
            chomp(s);
            int ok = is_sha(s);
            if (ok) snprintf(sha, n, "%.40s", s);
            free(s);
            if (ok) return 1;
        }
    }
    for (int d = 1; d >= 0; d--) {
        if (!dirs[d]) continue;
        char path[PATH_MAX];
        if (!join(path, sizeof(path), dirs[d], "packed-refs")) continue;
        char *s = slurp(path, 4 << 20);
        if (!s) continue;
        size_t rl = strlen(ref);
        char *save = NULL;
        for (char *line = strtok_r(s, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
            if (is_sha(line) && line[40] == ' ' && !strncmp(line + 41, ref, rl) && !line[41 + rl]) {
                snprintf(sha, n, "%.40s", line);
                free(s);
                return 1;
            }
        }
        free(s);
    }
    return 0;
}

int berrry_git_head(const char *dir, char *sha, size_t sha_len, char *repo, size_t repo_len) {
    char cur[PATH_MAX];
    if (!dir || !realpath(dir, cur)) return 0;
    for (;;) {
        char dotgit[PATH_MAX], gitdir[PATH_MAX] = "";
        struct stat st;
        if (join(dotgit, sizeof(dotgit), cur[1] ? cur : "", ".git") && stat(dotgit, &st) == 0) {
            if (S_ISDIR(st.st_mode)) {
                snprintf(gitdir, sizeof(gitdir), "%s", dotgit);
            } else {
                char *s = slurp(dotgit, 1024);   /* "gitdir: <path>" (worktree, submodule) */
                if (s && !strncmp(s, "gitdir: ", 8)) {
                    chomp(s);
                    if (s[8] == '/') snprintf(gitdir, sizeof(gitdir), "%s", s + 8);
                    else snprintf(gitdir, sizeof(gitdir), "%s/%s", cur, s + 8);
                }
                free(s);
            }
            if (!gitdir[0]) return 0;
            char common[PATH_MAX], path[PATH_MAX];
            snprintf(common, sizeof(common), "%s", gitdir);
            if (join(path, sizeof(path), gitdir, "commondir")) {
                char *c = slurp(path, 1024);
                if (c) {
                    chomp(c);
                    if (c[0] == '/') snprintf(common, sizeof(common), "%s", c);
                    else snprintf(common, sizeof(common), "%s/%s", gitdir, c);
                    free(c);
                }
            }
            if (!join(path, sizeof(path), gitdir, "HEAD")) return 0;
            char *head = slurp(path, 512);
            if (!head) return 0;
            chomp(head);
            int ok = 0;
            if (!strncmp(head, "ref: ", 5)) ok = resolve_ref(gitdir, common, head + 5, sha, sha_len);
            else if (is_sha(head)) { snprintf(sha, sha_len, "%.40s", head); ok = 1; }
            free(head);
            if (ok && repo) snprintf(repo, repo_len, "%s", cur[1] ? cur : "/");
            return ok;
        }
        char *slash = strrchr(cur, '/');
        if (!slash || slash == cur) return 0;   /* stop below / */
        *slash = '\0';
    }
}

/* ---- build info ---------------------------------------------------------------- */
#ifndef BERRRY_GIT_SHA
#define BERRRY_GIT_SHA "unknown"
#endif

const char *berrry_build_native(void) {
    return BERRRY_GIT_SHA[0] ? BERRRY_GIT_SHA : "unknown";
}

JSValue berrry_build_info(JSContext *ctx, const char *code_root) {
    const BerrryHost *host = berrry_engine_host();
    JSValue b = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, b, "native", JS_NewString(ctx, berrry_build_native()));
    char sha[48] = "";
    if (code_root && berrry_git_head(code_root, sha, sizeof(sha), NULL, 0))
        JS_SetPropertyStr(ctx, b, "js", JS_NewStringLen(ctx, sha, strlen(sha) < 12 ? strlen(sha) : 12));
    else
        JS_SetPropertyStr(ctx, b, "js", JS_NULL);
    JS_SetPropertyStr(ctx, b, "mode", JS_NewString(ctx, berrry_host_dev_mode() ? "dev" : "normal"));
    JS_SetPropertyStr(ctx, b, "platform", JS_NewString(ctx, host && host->name ? host->name : "unknown"));
    return b;
}

/* ---- last JS error ------------------------------------------------------------ */
static char g_last_error[1024];

void berrry_note_error(const char *msg, const char *stack) {
    snprintf(g_last_error, sizeof(g_last_error), "%s%s%.700s", msg ? msg : "",
             stack && *stack ? "\n" : "", stack ? stack : "");
}

const char *berrry_last_error(void) { return g_last_error; }

/* ---- file trees -------------------------------------------------------------- */
static int copy_file(const char *src, const char *dst, mode_t mode) {
    int in = open(src, O_RDONLY);
    if (in < 0) return -1;
    int out = open(dst, O_WRONLY | O_CREAT | O_TRUNC, mode & 0777);
    if (out < 0) { close(in); return -1; }
    char buf[65536];
    int rc = 0;
    for (;;) {
        ssize_t r = read(in, buf, sizeof(buf));
        if (r < 0) { if (errno == EINTR) continue; rc = -1; break; }
        if (r == 0) break;
        for (ssize_t off = 0; off < r;) {
            ssize_t w = write(out, buf + off, (size_t)(r - off));
            if (w < 0) { if (errno == EINTR) continue; rc = -1; break; }
            off += w;
        }
        if (rc) break;
    }
    close(in);
    if (close(out) != 0) rc = -1;
    if (rc == 0) chmod(dst, mode & 0777);   /* FUSE /sdcard ignores it; harmless */
    return rc;
}

static int copy_rec(const char *src, const char *dst, int *files, int depth) {
    if (depth > 64) return 1;
    DIR *d = opendir(src);
    if (!d) return -1;
    mkdirs(dst, 0755);
    int bad = 0;
    struct dirent *de;
    while ((de = readdir(d))) {
        if (!strcmp(de->d_name, ".") || !strcmp(de->d_name, "..")) continue;
        char s[PATH_MAX], t[PATH_MAX];
        if (!join(s, sizeof(s), src, de->d_name) || !join(t, sizeof(t), dst, de->d_name)) { bad++; continue; }
        struct stat st;
        if (lstat(s, &st) != 0) { bad++; continue; }
        if (S_ISDIR(st.st_mode)) {
            int r = copy_rec(s, t, files, depth + 1);
            bad += r < 0 ? 1 : r;
        } else if (S_ISREG(st.st_mode)) {
            if (copy_file(s, t, st.st_mode) == 0) { if (files) (*files)++; }
            else bad++;
        } else if (S_ISLNK(st.st_mode)) {
            char target[PATH_MAX];
            ssize_t n = readlink(s, target, sizeof(target) - 1);
            if (n < 0) { bad++; continue; }
            target[n] = '\0';
            unlink(t);
            if (symlink(target, t) != 0) bad++;
        }   /* sockets, fifos, devices: not part of a code tree */
    }
    closedir(d);
    return bad;
}

int berrry_copy_tree(const char *src, const char *dst, int *files_copied) {
    if (files_copied) *files_copied = 0;
    struct stat st;
    if (!src || !dst || stat(src, &st) != 0 || !S_ISDIR(st.st_mode)) return -1;
    return copy_rec(src, dst, files_copied, 0);
}

int berrry_move_aside(const char *path, const char *backup_dir, char *moved_to, size_t n) {
    if (moved_to && n) moved_to[0] = '\0';
    struct stat st;
    if (!path || lstat(path, &st) != 0) return 0;
    mkdirs(backup_dir, 0755);
    time_t now = time(NULL);
    struct tm tm;
    localtime_r(&now, &tm);
    const char *base = strrchr(path, '/');
    base = base ? base + 1 : path;
    char dst[PATH_MAX];
    for (int i = 0; i < 100; i++) {
        snprintf(dst, sizeof(dst), "%s/%04d%02d%02d-%02d%02d%02d%s%.0d-%s", backup_dir,
                 tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec,
                 i ? "-" : "", i, base);
        if (lstat(dst, &st) != 0) break;
    }
    if (rename(path, dst) != 0) return -1;
    if (moved_to) snprintf(moved_to, n, "%s", dst);
    return 0;
}

static int remove_rec(const char *path, int depth) {
    struct stat st;
    if (lstat(path, &st) != 0) return 0;
    if (!S_ISDIR(st.st_mode) || depth > 64) return unlink(path);
    DIR *d = opendir(path);
    if (d) {
        struct dirent *de;
        while ((de = readdir(d))) {
            if (!strcmp(de->d_name, ".") || !strcmp(de->d_name, "..")) continue;
            char c[PATH_MAX];
            if (join(c, sizeof(c), path, de->d_name)) remove_rec(c, depth + 1);
        }
        closedir(d);
    }
    return rmdir(path);
}

int berrry_remove_tree(const char *path) { return path && *path ? remove_rec(path, 0) : -1; }

/* ---- tar ------------------------------------------------------------------------ */
static int read_full(BerrryReadFn rd, void *c, void *buf, size_t n) {
    size_t got = 0;
    while (got < n) {
        long r = rd(c, (char *)buf + got, n - got);
        if (r <= 0) return -1;
        got += (size_t)r;
    }
    return 0;
}

static long long octal(const char *p, size_t n) {
    long long v = 0;
    for (size_t i = 0; i < n && p[i]; i++) {
        if (p[i] == ' ') continue;
        if (p[i] < '0' || p[i] > '7') break;
        v = v * 8 + (p[i] - '0');
    }
    return v;
}

static int safe_name(const char *name) {
    if (!*name || name[0] == '/') return 0;
    for (const char *p = name; *p;) {
        const char *e = strchr(p, '/');
        size_t len = e ? (size_t)(e - p) : strlen(p);
        if (len == 2 && p[0] == '.' && p[1] == '.') return 0;
        p += len;
        if (*p == '/') p++;
    }
    return 1;
}

/* "<len> key=value\n" records: pull one key. */
static int pax_get(const char *data, size_t n, const char *key, char *out, size_t out_len) {
    size_t kl = strlen(key);
    size_t i = 0;
    while (i < n) {
        size_t len = 0, j = i;
        while (j < n && isdigit((unsigned char)data[j])) len = len * 10 + (size_t)(data[j++] - '0');
        if (!len || j >= n || data[j] != ' ' || i + len > n) break;
        const char *kv = data + j + 1;
        size_t kvlen = len - (j + 1 - i);
        if (kvlen > kl + 1 && !strncmp(kv, key, kl) && kv[kl] == '=') {
            size_t vl = kvlen - kl - 2;   /* minus '=' and '\n' */
            if (vl >= out_len) vl = out_len - 1;
            memcpy(out, kv + kl + 1, vl);
            out[vl] = '\0';
            return 1;
        }
        i += len;
    }
    return 0;
}

int berrry_untar(BerrryReadFn rd, void *rctx, const char *dst, const char *strip,
                 char *commit, size_t commit_len) {
    unsigned char h[512];
    char long_name[PATH_MAX] = "";
    int files = 0;
    size_t sl = strip ? strlen(strip) : 0;
    if (commit && commit_len) commit[0] = '\0';
    mkdirs(dst, 0755);
    for (;;) {
        if (read_full(rd, rctx, h, sizeof(h)) != 0) return files ? files : -1;
        int zero = 1;
        for (int i = 0; i < 512; i++) if (h[i]) { zero = 0; break; }
        if (zero) return files;   /* end-of-archive block */
        long long size = octal((const char *)h + 124, 12);
        if (size < 0 || size > (1LL << 31)) return -1;
        char type = (char)h[156];
        size_t padded = (size_t)((size + 511) & ~511LL);
        char name[PATH_MAX];
        if (long_name[0]) {
            snprintf(name, sizeof(name), "%s", long_name);
            long_name[0] = '\0';
        } else if (!memcmp(h + 257, "ustar", 5) && h[345]) {
            snprintf(name, sizeof(name), "%.155s/%.100s", (const char *)h + 345, (const char *)h);
        } else {
            snprintf(name, sizeof(name), "%.100s", (const char *)h);
        }
        if (type == 'x' || type == 'g' || type == 'L') {
            if (padded > (1u << 20)) return -1;
            char *data = malloc(padded + 1);
            if (!data || read_full(rd, rctx, data, padded) != 0) { free(data); return -1; }
            data[size] = '\0';
            if (type == 'L') snprintf(long_name, sizeof(long_name), "%s", data);
            else if (type == 'x') pax_get(data, (size_t)size, "path", long_name, sizeof(long_name));
            else if (commit && commit_len) pax_get(data, (size_t)size, "comment", commit, commit_len);
            free(data);
            continue;
        }
        int want = safe_name(name) && (!sl || !strncmp(name, strip, sl)) && strlen(name) > sl;
        char out[PATH_MAX] = "";
        if (want && !join(out, sizeof(out), dst, name + sl)) want = 0;
        if (want && type == '5') {
            mkdirs(out, 0755);
        } else if (want && (type == '0' || type == '\0')) {
            char parent[PATH_MAX];
            snprintf(parent, sizeof(parent), "%s", out);
            char *slash = strrchr(parent, '/');
            if (slash) { *slash = '\0'; mkdirs(parent, 0755); }
            mode_t mode = (mode_t)(octal((const char *)h + 100, 8) & 0777);
            int fd = open(out, O_WRONLY | O_CREAT | O_TRUNC, mode ? mode : 0644);
            long long left = size;
            char buf[65536];
            while (left > 0) {
                size_t chunk = left > (long long)sizeof(buf) ? sizeof(buf) : (size_t)left;
                if (read_full(rd, rctx, buf, chunk) != 0) { if (fd >= 0) close(fd); return -1; }
                if (fd >= 0 && write(fd, buf, chunk) != (ssize_t)chunk) { close(fd); fd = -1; }
                left -= (long long)chunk;
            }
            if (fd >= 0) { close(fd); files++; }
            size_t pad = padded - (size_t)size;
            if (pad && read_full(rd, rctx, buf, pad) != 0) return -1;
            continue;
        }
        /* skipped: not ours, a symlink, a device */
        char skip[4096];
        for (size_t left = padded; left > 0;) {
            size_t chunk = left > sizeof(skip) ? sizeof(skip) : left;
            if (read_full(rd, rctx, skip, chunk) != 0) return -1;
            left -= chunk;
        }
    }
}

int berrry_is_rescue_link(const char *url) {
    static const char want[] = "berrry://rescue";
    if (!url) return 0;
    for (size_t i = 0; i < sizeof(want) - 1; i++)
        if (tolower((unsigned char)url[i]) != want[i]) return 0;
    const char *rest = url + sizeof(want) - 1;
    while (*rest == '/') rest++;
    return !*rest || *rest == '?' || *rest == '#';
}

/* ---- rescue env ------------------------------------------------------------------ */
static void json_str(char **o, size_t *left, const char *key, const char *val) {
    int w;
    if (!val) {
        w = snprintf(*o, *left, "\"%s\":null,", key);
    } else {
        w = snprintf(*o, *left, "\"%s\":\"", key);
        if (w > 0 && (size_t)w < *left) { *o += w; *left -= (size_t)w; } else return;
        for (const unsigned char *p = (const unsigned char *)val; *p && *left > 8; p++) {
            if (*p == '"' || *p == '\\') { *(*o)++ = '\\'; *(*o)++ = (char)*p; *left -= 2; }
            else if (*p == '\n') { *(*o)++ = '\\'; *(*o)++ = 'n'; *left -= 2; }
            else if (*p < 0x20) { w = snprintf(*o, *left, "\\u%04x", *p); *o += w; *left -= (size_t)w; }
            else { *(*o)++ = (char)*p; (*left)--; }
        }
        w = snprintf(*o, *left, "\",");
    }
    if (w > 0 && (size_t)w < *left) { *o += w; *left -= (size_t)w; }
}

static void json_num(char **o, size_t *left, const char *key, long long v) {
    int w = snprintf(*o, *left, "\"%s\":%lld,", key, v);
    if (w > 0 && (size_t)w < *left) { *o += w; *left -= (size_t)w; }
}

char *berrry_rescue_info_json(const BerrryRescueInfo *i) {
    size_t cap = 8192, left = cap;
    char *buf = malloc(cap), *o = buf;
    if (!buf) return NULL;
    *o++ = '{'; left--;
    json_str(&o, &left, "screen", i->screen ? i->screen : "rescue");
    json_str(&o, &left, "reason", i->reason ? i->reason : "manual");
    json_str(&o, &left, "error", i->error && *i->error ? i->error : NULL);
    json_str(&o, &left, "mode", berrry_mode_name(i->mode));
    json_num(&o, &left, "canSwitch", i->can_switch);
    json_num(&o, &left, "canReset", i->can_reset);
    json_num(&o, &left, "retry", i->retry);
    json_num(&o, &left, "starts", i->starts);
    json_str(&o, &left, "home", i->home);
    json_str(&o, &left, "codeRoot", i->code_root);
    json_str(&o, &left, "otherHome", i->other_home);
    json_str(&o, &left, "repo", i->repo && *i->repo ? i->repo : NULL);
    json_str(&o, &left, "codeSubdir", i->code_subdir);
    json_str(&o, &left, "lastGood", i->last_good && *i->last_good ? i->last_good : NULL);
    json_num(&o, &left, "lastGoodAt", i->last_good_s);
    json_str(&o, &left, "shipped", i->shipped);
    json_str(&o, &left, "shell", i->shell);
    json_str(&o, &left, "logsDir", i->logs_dir);
    json_str(&o, &left, "rollbackBackup", i->rollback_backup && *i->rollback_backup ? i->rollback_backup : NULL);
    json_str(&o, &left, "storage", i->storage);
    json_str(&o, &left, "notice", i->notice);
    json_str(&o, &left, "auto", i->auto_action);
    if (o[-1] == ',') { o--; left++; }
    *o++ = '}';
    *o = '\0';
    return buf;
}

static JSValue js_rescue_act(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    const char *action = argc > 0 ? JS_ToCString(ctx, argv[0]) : NULL;
    const char *arg = argc > 1 && JS_IsString(argv[1]) ? JS_ToCString(ctx, argv[1]) : NULL;
    const BerrryHost *host = berrry_engine_host();
    char msg[512] = "not on this host";
    int ok = 0;
    if (action && host->rescue_action) ok = host->rescue_action(action, arg, msg, sizeof(msg));
    JSValue res = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, res, "ok", JS_NewBool(ctx, ok));
    JS_SetPropertyStr(ctx, res, "message", JS_NewString(ctx, msg));
    if (action) JS_FreeCString(ctx, action);
    if (arg) JS_FreeCString(ctx, arg);
    return res;
}

static JSValue js_system_rescue(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    const char *arg = argc > 0 && JS_IsString(argv[0]) ? JS_ToCString(ctx, argv[0]) : NULL;
    const BerrryHost *host = berrry_engine_host();
    char msg[256] = "";
    int ok = host->rescue_action ? host->rescue_action("enter", arg, msg, sizeof(msg)) : 0;
    if (arg) JS_FreeCString(ctx, arg);
    return JS_NewBool(ctx, ok);
}

void berrry_rescue_install(JSContext *ctx, JSValue env, const char *info_json) {
    const char *json = info_json && *info_json ? info_json : "{}";
    JSValue info = JS_ParseJSON(ctx, json, strlen(json), "<rescue-info>");
    if (!JS_IsObject(info)) {
        if (JS_IsException(info)) { JSValue ex = JS_GetException(ctx); JS_FreeValue(ctx, ex); }
        JS_FreeValue(ctx, info);
        info = JS_NewObject(ctx);
    }
    JS_SetPropertyStr(ctx, info, "act", JS_NewCFunction(ctx, js_rescue_act, "act", 2));
    JS_SetPropertyStr(ctx, env, "rescue", info);
}

void berrry_mode_install(JSContext *ctx, JSValue env, JSValue system) {
    (void)env;
    JS_SetPropertyStr(ctx, system, "devMode", JS_NewBool(ctx, berrry_host_dev_mode()));
    JS_SetPropertyStr(ctx, system, "verboseLogs", JS_NewBool(ctx, berrry_verbose_logs()));
    if (berrry_engine_host()->rescue_action)
        JS_SetPropertyStr(ctx, system, "rescue", JS_NewCFunction(ctx, js_system_rescue, "rescue", 1));
}
