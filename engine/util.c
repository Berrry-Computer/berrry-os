/* engine/util.c -- Small host-neutral helpers: errors, files, paths, clamps, clocks, option parsing helpers.
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"


void die(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
    exit(1);
}

char *read_file(const char *path, size_t *len_out) {
    FILE *f = fopen(path, "rb");
    if (!f) {
        fprintf(stderr, "read %s failed: %s\n", path, strerror(errno));
        return NULL;
    }
    if (fseek(f, 0, SEEK_END) != 0) {
        fclose(f);
        return NULL;
    }
    long n = ftell(f);
    if (n < 0) {
        fclose(f);
        return NULL;
    }
    rewind(f);
    char *buf = (char *)malloc((size_t)n + 1);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    size_t got = fread(buf, 1, (size_t)n, f);
    fclose(f);
    if (got != (size_t)n) {
        free(buf);
        return NULL;
    }
    buf[got] = '\0';
    if (len_out) {
        *len_out = got;
    }
    return buf;
}

void hex_preview(const char *data, size_t len, char *out, size_t out_len) {
    static const char hex[] = "0123456789abcdef";
    if (!out || out_len == 0) {
        return;
    }
    out[0] = '\0';
    if (!data || len == 0 || out_len < 3) {
        return;
    }
    size_t max_bytes = len;
    size_t cap_bytes = (out_len - 1) / 2;
    if (max_bytes > cap_bytes) max_bytes = cap_bytes;
    if (max_bytes > 12) max_bytes = 12;
    for (size_t i = 0; i < max_bytes; i++) {
        unsigned char c = (unsigned char)data[i];
        out[i * 2] = hex[c >> 4];
        out[i * 2 + 1] = hex[c & 0x0f];
    }
    out[max_bytes * 2] = '\0';
}

int file_exists(const char *path) {
    struct stat st;
    return path && stat(path, &st) == 0 && S_ISREG(st.st_mode);
}

int path_exists(const char *path) {
    struct stat st;
    return path && stat(path, &st) == 0;
}

int ends_with(const char *s, const char *suffix) {
    size_t sl = strlen(s);
    size_t tl = strlen(suffix);
    return sl >= tl && strcmp(s + sl - tl, suffix) == 0;
}

long long stat_mtime_ns(const struct stat *st) {
    if (!st) return 0;
#if defined(__APPLE__)
    return (long long)st->st_mtimespec.tv_sec * 1000000000LL + st->st_mtimespec.tv_nsec;
#elif defined(_GNU_SOURCE) || defined(__linux__)
    return (long long)st->st_mtim.tv_sec * 1000000000LL + st->st_mtim.tv_nsec;
#else
    return (long long)st->st_mtime * 1000000000LL;
#endif
}

char *xstrdup(const char *s) {
    char *out = strdup(s ? s : "");
    if (!out) {
        die("out of memory");
    }
    return out;
}

char *dirname_dup(const char *path) {
    const char *slash = path ? strrchr(path, '/') : NULL;
    if (!slash) {
        return xstrdup(".");
    }
    if (slash == path) {
        return xstrdup("/");
    }
    size_t n = (size_t)(slash - path);
    char *out = (char *)malloc(n + 1);
    if (!out) {
        die("out of memory");
    }
    memcpy(out, path, n);
    out[n] = '\0';
    return out;
}

char *join_path(const char *a, const char *b) {
    if (!b || !*b) {
        return xstrdup(a);
    }
    if (b[0] == '/') {
        return xstrdup(b);
    }
    size_t al = strlen(a);
    size_t bl = strlen(b);
    int need_slash = al > 0 && a[al - 1] != '/';
    char *out = (char *)malloc(al + (size_t)need_slash + bl + 1);
    if (!out) {
        die("out of memory");
    }
    memcpy(out, a, al);
    if (need_slash) {
        out[al++] = '/';
    }
    memcpy(out + al, b, bl + 1);
    return out;
}

char *realpath_or_dup(const char *path) {
    char *resolved = realpath(path, NULL);
    return resolved ? resolved : xstrdup(path);
}

/* A default git identity for a device nobody has set one on: without it git
 * (stash, commit, the agents' commits) refuses to sign. Appends whichever of
 * user.name / user.email the global config at config_path lacks, as
 * "Berrry OS (<device_label>)" <device@berrry.app>; a name or email already
 * set, in any [user] section, is never changed. Returns 1 when it wrote, 0
 * when nothing was missing, -1 when the file could not be written. */
int berrry_ensure_git_identity(const char *config_path, const char *device_label) {
    int has_name = 0, has_email = 0, in_user = 0, ends_nl = 1;
    char line[1024];
    FILE *f = fopen(config_path, "r");
    if (f) {
        while (fgets(line, sizeof line, f)) {
            size_t n = strlen(line);
            ends_nl = n > 0 && line[n - 1] == '\n';
            char *p = line;
            while (*p == ' ' || *p == '\t') p++;
            if (*p == '[') {
                p++;
                while (*p == ' ') p++;
                /* [user] only: [user "x"] is a subsection, user.x.name */
                in_user = strncasecmp(p, "user", 4) == 0;
                for (p += 4; in_user && *p == ' '; p++) {}
                in_user = in_user && *p == ']';
            } else if (in_user) {
                size_t k = strcspn(p, " \t=\r\n");
                if (k == 4 && strncasecmp(p, "name", 4) == 0) has_name = 1;
                if (k == 5 && strncasecmp(p, "email", 5) == 0) has_email = 1;
            }
        }
        fclose(f);
    }
    if (has_name && has_email) return 0;
    char *dir = dirname_dup(config_path);
    for (char *s = dir ? strchr(dir + 1, '/') : NULL; s; s = strchr(s + 1, '/')) {
        *s = 0; mkdir(dir, 0700); *s = '/';
    }
    if (dir) { mkdir(dir, 0700); free(dir); }
    f = fopen(config_path, "a");
    if (!f) return -1;
    fprintf(f, "%s[user]\n", ends_nl ? "" : "\n");
    if (!has_name) {
        if (device_label && *device_label) fprintf(f, "\tname = Berrry OS (%s)\n", device_label);
        else fprintf(f, "\tname = Berrry OS\n");
    }
    if (!has_email) fprintf(f, "\temail = device@berrry.app\n");
    return fclose(f) == 0 ? 1 : -1;
}

double clamp_double(double v, double lo, double hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

int clamp_int(int v, int lo, int hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

int round_double(double v) {
    return (int)(v >= 0.0 ? v + 0.5 : v - 0.5);
}

/* The virtual clock of a conformance run (engine/trace.c, docs/web-conformance.md):
 * -1 = off (the real monotonic clock); otherwise the ms every engine clock
 * read returns, moved only by the host's timeline loop (berrry_vclock_set). */
volatile long long g_berrry_vclock_ms = -1;

long long monotonic_ms(void) {
    if (g_berrry_vclock_ms >= 0) return g_berrry_vclock_ms;
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000LL;
}

long long monotonic_us(void) {
    if (g_berrry_vclock_ms >= 0) return g_berrry_vclock_ms * 1000LL;
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000000LL + ts.tv_nsec / 1000LL;
}

long long render_profile_start(Runner *r) {
    return r && r->profile_render ? monotonic_us() : 0;
}

void render_profile_finish(Runner *r, enum RenderProfileOp op, long long started_us) {
    if (!r || !r->profile_render || started_us <= 0 ||
        r->profile_phase < 0 || r->profile_phase >= RENDER_PHASE_COUNT ||
        op < 0 || op >= RENDER_OP_COUNT) {
        return;
    }
    r->profile_us[r->profile_phase][op] += monotonic_us() - started_us;
    r->profile_calls[r->profile_phase][op]++;
}

int parse_positive_int(const char *s) {
    if (!s || !*s) {
        return 0;
    }
    char *end = NULL;
    long v = strtol(s, &end, 10);
    if (end == s || v <= 0 || v > 1000) {
        return 0;
    }
    return (int)v;
}

int parse_refresh_mode(const char *s, int fallback) {
    if (!s || !*s) {
        return fallback;
    }
    if (strcmp(s, "none") == 0 || strcmp(s, "off") == 0 || strcmp(s, "0") == 0) {
        return REFRESH_NONE;
    }
    if (strcmp(s, "bare") == 0 || strcmp(s, "fast") == 0 || strcmp(s, "eips") == 0) {
        return REFRESH_BARE;
    }
    if (strcmp(s, "partial") == 0 || strcmp(s, "auto") == 0) {
        return REFRESH_PARTIAL;
    }
    if (strcmp(s, "full") == 0 || strcmp(s, "gc16") == 0) {
        return REFRESH_FULL;
    }
    /* Opt-in: talk to the EPDC directly. Unverified on hardware -- it falls
     * back to eips per-frame if the driver rejects both struct layouts. */
    if (strcmp(s, "ioctl") == 0 || strcmp(s, "epdc") == 0 || strcmp(s, "region") == 0) {
        return REFRESH_IOCTL;
    }
    return -1;
}

const char *refresh_mode_name(int mode) {
    switch (mode) {
        case REFRESH_NONE: return "none";
        case REFRESH_IOCTL: return "ioctl";
        case REFRESH_BARE: return "bare";
        case REFRESH_PARTIAL: return "partial";
        case REFRESH_FULL: return "full";
        default: return "unknown";
    }
}

int parse_tap_arg(const char *s, int *x, int *y) {
    if (!s || !*s) {
        return -1;
    }
    int tx = 0;
    int ty = 0;
    char tail = 0;
    if (sscanf(s, "%d,%d%c", &tx, &ty, &tail) != 2) {
        return -1;
    }
    if (tx < 0 || ty < 0) {
        return -1;
    }
    *x = tx;
    *y = ty;
    return 0;
}
