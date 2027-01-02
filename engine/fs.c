/* engine/fs.c -- env.fs: sandboxed path resolution, atomic writes, state sidecar paths, env.cache/cacheShared/scratch stores.
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"
#include <sys/time.h>

static int path_has_parent_ref(const char *path);
static char *resolve_env_fs_write_path(Runner *r, const char *arg);
static char *resolve_env_fs_path_impl(Runner *r, const char *arg, int prefer_existing);
static char *resolve_env_fs_write_path_impl(Runner *r, const char *arg);
static void ensure_parent_dir(const char *path);
static int fsync_parent_dir(const char *path);
static size_t utf8_trim_end(const unsigned char *buf, size_t len);

/* BERRRY_CONFORM (engine/trace.c): env.fs answers only what a browser host
 * can answer too. A file's mtime is the run's virtual clock when it was
 * written, a directory is size 0 / mtime 0, and listings come in name order
 * (readdir order differs per filesystem anyway). */
static void conform_stamp(const char *path) {
    if (!berrry_conform_on() || !path) return;
    long long ms = berrry_conform_now_ms();
    struct timeval tv[2];
    tv[0].tv_sec = tv[1].tv_sec = (time_t)(ms / 1000);
    tv[0].tv_usec = tv[1].tv_usec = 0;
    utimes(path, tv);
}

static void conform_stat_fields(const struct stat *st, double *size, double *mtime) {
    *size = (double)st->st_size;
    *mtime = (double)st->st_mtime * 1000.0;
    if (berrry_conform_on() && S_ISDIR(st->st_mode)) *size = *mtime = 0.0;
}

static int cmp_names(const void *a, const void *b) {
    return strcmp(*(char *const *)a, *(char *const *)b);
}

/* The entries of an open directory minus . and .., sorted under conform.
 * Caller frees each name and the array. */
static char **list_dir_names(DIR *d, uint32_t *count) {
    uint32_t n = 0, cap = 16;
    char **names = malloc(cap * sizeof(char *));
    struct dirent *ent;
    while (names && (ent = readdir(d)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        if (n == cap) {
            char **grown = realloc(names, (cap *= 2) * sizeof(char *));
            if (!grown) break;
            names = grown;
        }
        names[n++] = xstrdup(ent->d_name);
    }
    if (names && berrry_conform_on()) qsort(names, n, sizeof(char *), cmp_names);
    *count = names ? n : 0;
    return names;
}

int str_starts_with(const char *s, const char *prefix) {
    size_t n = strlen(prefix);
    return s && strncmp(s, prefix, n) == 0;
}

/* Every env.fs / image path goes through these two; BERRRY_TRACE_FILES
 * (engine/trace.c) records what was asked for and where it landed. */
char *resolve_env_fs_path(Runner *r, const char *arg, int prefer_existing) {
    char *path = resolve_env_fs_path_impl(r, arg, prefer_existing);
    berrry_trace_file("read", arg, path);
    return path;
}

static char *resolve_env_fs_write_path(Runner *r, const char *arg) {
    char *path = resolve_env_fs_write_path_impl(r, arg);
    berrry_trace_file("write", arg, path);
    return path;
}

static char *resolve_env_fs_path_impl(Runner *r, const char *arg, int prefer_existing) {
    if (!arg || !*arg) {
        return NULL;
    }
    if (berrry_engine_host()->fs_resolve) {
        return berrry_engine_host()->fs_resolve(arg, 0);
    }

    const char *root = (r && r->module_root && *r->module_root) ? r->module_root : ".";
    const char *android_vibe_root = "/sdcard/berry-os/vibe";
    const char *android_vibe_data = "/sdcard/berry-os/vibe/data";

    /* --data-root points VIBE_DATA somewhere else so a widget can be reviewed
     * against fixture data. Most data-driven apps ship no data in the repo, so
     * a plain render only ever exercises their empty state. */
    if (r && r->data_root && *r->data_root) {
        if (strcmp(arg, android_vibe_data) == 0) {
            return xstrdup(r->data_root);
        }
        if (str_starts_with(arg, "/sdcard/berry-os/vibe/data/")) {
            return join_path(r->data_root, arg + strlen("/sdcard/berry-os/vibe/data/"));
        }
    }

    if (strcmp(arg, android_vibe_data) == 0) {
        return join_path(root, "data");
    }
    if (str_starts_with(arg, "/sdcard/berry-os/vibe/data/")) {
        char *data_root = join_path(root, "data");
        char *out = join_path(data_root, arg + strlen("/sdcard/berry-os/vibe/data/"));
        free(data_root);
        return out;
    }
    if (strcmp(arg, android_vibe_root) == 0) {
        return xstrdup(root);
    }
    if (str_starts_with(arg, "/sdcard/berry-os/vibe/")) {
        return join_path(root, arg + strlen("/sdcard/berry-os/vibe/"));
    }
    if (berrry_engine_host()->fs_user_root && str_starts_with(arg, "/sdcard/berry-os/")) {
        return join_path(berrry_engine_host()->fs_user_root, arg + strlen("/sdcard/berry-os/"));
    }
    if (arg[0] == '/') {
        return xstrdup(arg);
    }

    /* Relative paths are the common case for data-driven widgets
     * (env.fs.read('summary/...')), so --data-root has to cover them too. */
    if (r && r->data_root && *r->data_root) {
        char *fixture = join_path(r->data_root, arg);
        if (!prefer_existing || path_exists(fixture)) {
            return fixture;
        }
        free(fixture);
    }

    char *data_root = join_path(root, "data");
    char *candidate = join_path(data_root, arg);
    free(data_root);
    if (!prefer_existing || path_exists(candidate)) {
        return candidate;
    }
    free(candidate);

    candidate = join_path(root, arg);
    if (path_exists(candidate)) {
        return candidate;
    }
    free(candidate);

    data_root = join_path(root, "data");
    candidate = join_path(data_root, arg);
    free(data_root);
    return candidate;
}

static int path_has_parent_ref(const char *path) {
    if (!path) {
        return 1;
    }
    const char *p = path;
    while (*p) {
        while (*p == '/') {
            p++;
        }
        const char *start = p;
        while (*p && *p != '/') {
            p++;
        }
        if ((size_t)(p - start) == 2 && start[0] == '.' && start[1] == '.') {
            return 1;
        }
    }
    return 0;
}

static char *resolve_env_fs_write_path_impl(Runner *r, const char *arg) {
    if (!arg || !*arg) {
        return NULL;
    }
    if (berrry_engine_host()->fs_resolve) {
        return berrry_engine_host()->fs_resolve(arg, 1);
    }
    if (path_has_parent_ref(arg)) {
        return NULL;
    }

    const char *root = (r && r->module_root && *r->module_root) ? r->module_root : ".";
    const char *android_vibe_data = "/sdcard/berry-os/vibe/data";
    char *data_root = join_path(root, "data");
    /* A read-only module root (the iOS app bundle): the host owns writable storage. */
    if ((berrry_engine_host()->data_root_for_writes || berrry_conform_on()) && r && r->data_root) {
        free(data_root);
        data_root = xstrdup(r->data_root);
    }
    char *out = NULL;
    const char *alias = berrry_engine_host()->fs_data_alias;
    size_t alias_len = alias ? strlen(alias) : 0;

    if (strcmp(arg, android_vibe_data) == 0) {
        out = xstrdup(data_root);
    } else if (str_starts_with(arg, "/sdcard/berry-os/vibe/data/")) {
        out = join_path(data_root, arg + strlen("/sdcard/berry-os/vibe/data/"));
    } else if (alias_len && strncmp(arg, alias, alias_len) == 0 && arg[alias_len] == '/') {
        out = join_path(data_root, arg + alias_len + 1);
    } else if (arg[0] != '/') {
        out = join_path(data_root, arg);
    }

    free(data_root);
    return out;
}

static void ensure_parent_dir(const char *path) {
    if (!path || !*path) {
        return;
    }
    char tmp[1024];
    snprintf(tmp, sizeof(tmp), "%s", path);
    char *slash = strrchr(tmp, '/');
    if (!slash || slash == tmp) {
        return;
    }
    *slash = '\0';
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            (void)mkdir(tmp, 0755);
            *p = '/';
        }
    }
    (void)mkdir(tmp, 0755);
}

static int fsync_parent_dir(const char *path) {
    char *dir = dirname_dup(path);
    int fd = open(dir, O_RDONLY);
    free(dir);
    if (fd < 0) {
        return 0;
    }
    (void)fsync(fd);
    close(fd);
    return 0;
}

/* Write to "<path>.tmp.<pid>" and rename it over path, so a reader (or the
 * next start after a kill) sees the old file or the new one, never a torn
 * one. durable adds an fsync of the file and its directory, which also
 * survives power loss but costs 5-50 ms on flash/FUSE: state saves pay it,
 * env.fs.write/writeBytes (map tiles, caches, one call per frame at worst)
 * do not. */
static int write_file_replace(const char *path, const char *data, size_t len,
                              int trailing_newline, int durable) {
    if (!path || !*path || !data) {
        return -1;
    }
    ensure_parent_dir(path);

    char tmp[1200];
    if (snprintf(tmp, sizeof(tmp), "%s.tmp.%ld", path, (long)getpid()) >= (int)sizeof(tmp)) {
        errno = ENAMETOOLONG;
        return -1;
    }

    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        return -1;
    }

    int ok = 1;
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, data + off, len - off);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            ok = 0;
            break;
        }
        if (n == 0) {
            ok = 0;
            break;
        }
        off += (size_t)n;
    }
    if (ok && trailing_newline) {
        const char nl = '\n';
        int wrote_newline = 0;
        while (!wrote_newline) {
            ssize_t n = write(fd, &nl, 1);
            if (n == 1) {
                wrote_newline = 1;
                break;
            }
            if (n == 0) {
                ok = 0;
                break;
            }
            if (errno == EINTR) {
                continue;
            }
            ok = 0;
            break;
        }
    }
    if (ok && durable && fsync(fd) != 0) {
        ok = 0;
    }
    if (close(fd) != 0) {
        ok = 0;
    }
    if (!ok) {
        unlink(tmp);
        return -1;
    }
    if (rename(tmp, path) != 0) {
        int saved = errno;
        unlink(tmp);
        errno = saved;
        return -1;
    }
    if (durable) {
        (void)fsync_parent_dir(path);
    }
    return 0;
}

int write_file_atomic(const char *path, const char *data, size_t len, int trailing_newline) {
    return write_file_replace(path, data, len, trailing_newline, 1);
}

char *state_sidecar_path(const char *state_path, const char *suffix) {
    if (!state_path || !*state_path || !suffix || !*suffix) {
        return NULL;
    }
    size_t path_len = strlen(state_path);
    size_t suffix_len = strlen(suffix);
    size_t base_len = path_len;
    if (path_len > 5 && strcmp(state_path + path_len - 5, ".json") == 0) {
        base_len = path_len - 5;
    }
    char *out = (char *)malloc(base_len + suffix_len + 1);
    if (!out) {
        die("out of memory");
    }
    memcpy(out, state_path, base_len);
    memcpy(out + base_len, suffix, suffix_len + 1);
    return out;
}

char *child_state_path_for_state(const char *state_path) {
    return state_sidecar_path(state_path, ".children.json");
}

char *route_session_path_for_state(const char *state_path) {
    return state_sidecar_path(state_path, ".routes.json");
}

static size_t utf8_trim_end(const unsigned char *buf, size_t len) {
    if (len == 0) {
        return 0;
    }

    size_t i = len - 1;
    while (i > 0 && (buf[i] & 0xc0) == 0x80) {
        i--;
    }

    unsigned char lead = buf[i];
    size_t need = 1;
    if (lead < 0x80) {
        need = 1;
    } else if ((lead & 0xe0) == 0xc0) {
        need = 2;
    } else if ((lead & 0xf0) == 0xe0) {
        need = 3;
    } else if ((lead & 0xf8) == 0xf0) {
        need = 4;
    } else {
        return i;
    }
    return len - i >= need ? len : i;
}

JSValue js_env_fs_read(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!path || !file_exists(path)) {
        free(path);
        return JS_NULL;
    }

    size_t len = 0;
    char *src = read_file(path, &len);
    free(path);
    if (!src) {
        return JS_NULL;
    }
    JSValue out = JS_NewStringLen(ctx, src, len);
    free(src);
    return out;
}

JSValue js_env_fs_read_head(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    int max_bytes = js_int_arg(ctx, argv, 1, 0);
    if (max_bytes <= 0) {
        JS_FreeCString(ctx, arg);
        return JS_NULL;
    }
    if (max_bytes > 1024 * 1024) {
        max_bytes = 1024 * 1024;
    }

    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!path || !file_exists(path)) {
        free(path);
        return JS_NULL;
    }

    FILE *f = fopen(path, "rb");
    free(path);
    if (!f) {
        return JS_NULL;
    }
    char *buf = (char *)malloc((size_t)max_bytes + 1);
    if (!buf) {
        fclose(f);
        return JS_NULL;
    }
    size_t got = fread(buf, 1, (size_t)max_bytes, f);
    fclose(f);
    got = utf8_trim_end((const unsigned char *)buf, got);
    buf[got] = '\0';
    JSValue out = JS_NewStringLen(ctx, buf, got);
    free(buf);
    return out;
}

JSValue js_env_fs_read_tail(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    int max_bytes = js_int_arg(ctx, argv, 1, 0);
    if (max_bytes <= 0) {
        JS_FreeCString(ctx, arg);
        return JS_NULL;
    }
    if (max_bytes > 1024 * 1024) {
        max_bytes = 1024 * 1024;
    }

    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!path || !file_exists(path)) {
        free(path);
        return JS_NULL;
    }

    FILE *f = fopen(path, "rb");
    free(path);
    if (!f) {
        return JS_NULL;
    }
    /* fseeko/ftello: off_t is 64-bit on musl (Kindle ARMv7), Darwin and
     * 64-bit bionic; long is 32-bit on ARMv7, so ftell fails past 2 GB. */
    if (fseeko(f, 0, SEEK_END) != 0) {
        fclose(f);
        return JS_NULL;
    }
    off_t size = ftello(f);
    if (size < 0) {
        fclose(f);
        return JS_NULL;
    }
    off_t read_n = size < (off_t)max_bytes ? size : (off_t)max_bytes;
    if (fseeko(f, size - read_n, SEEK_SET) != 0) {
        fclose(f);
        return JS_NULL;
    }

    char *buf = (char *)malloc((size_t)read_n + 1);
    if (!buf) {
        fclose(f);
        return JS_NULL;
    }
    size_t got = fread(buf, 1, (size_t)read_n, f);
    fclose(f);
    buf[got] = '\0';

    char *startp = buf;
    if (read_n < size) {
        while (got > 0 && (((unsigned char)*startp) & 0xc0) == 0x80) {
            startp++;
            got--;
        }
    }
    JSValue out = JS_NewStringLen(ctx, startp, got);
    free(buf);
    return out;
}

JSValue js_env_fs_stat(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!path) {
        return JS_NULL;
    }

    struct stat st;
    if (stat(path, &st) != 0) {
        free(path);
        return JS_NULL;
    }
    free(path);

    JSValue obj = JS_NewObject(ctx);
    double size, mtime;
    conform_stat_fields(&st, &size, &mtime);
    JS_SetPropertyStr(ctx, obj, "size", JS_NewFloat64(ctx, size));
    JS_SetPropertyStr(ctx, obj, "mtime", JS_NewFloat64(ctx, mtime));
    JS_SetPropertyStr(ctx, obj, "isDir", JS_NewBool(ctx, S_ISDIR(st.st_mode)));
    JS_SetPropertyStr(ctx, obj, "isFile", JS_NewBool(ctx, S_ISREG(st.st_mode)));
    return obj;
}

JSValue js_env_fs_read_dir(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!path) {
        return JS_NULL;
    }

    DIR *d = opendir(path);
    free(path);
    if (!d) {
        return JS_NULL;
    }

    JSValue arr = JS_NewArray(ctx);
    uint32_t n = 0;
    char **names = list_dir_names(d, &n);
    closedir(d);
    for (uint32_t i = 0; i < n; i++) {
        JS_SetPropertyUint32(ctx, arr, i, JS_NewString(ctx, names[i]));
        free(names[i]);
    }
    free(names);
    return arr;
}

JSValue js_env_fs_read_dir_stat(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NULL;
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    char *dirpath = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    if (!dirpath) {
        return JS_NULL;
    }

    DIR *d = opendir(dirpath);
    if (!d) {
        free(dirpath);
        return JS_NULL;
    }

    JSValue arr = JS_NewArray(ctx);
    uint32_t n = 0, count = 0;
    char **names = list_dir_names(d, &n);
    for (uint32_t i = 0; i < n; i++) {
        char *full = join_path(dirpath, names[i]);
        struct stat st;
        memset(&st, 0, sizeof(st));
        int ok = stat(full, &st) == 0;
        free(full);
        double size = 0.0, mtime = 0.0;
        if (ok) conform_stat_fields(&st, &size, &mtime);

        JSValue obj = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, obj, "name", JS_NewString(ctx, names[i]));
        free(names[i]);
        JS_SetPropertyStr(ctx, obj, "size", JS_NewFloat64(ctx, size));
        JS_SetPropertyStr(ctx, obj, "mtime", JS_NewFloat64(ctx, mtime));
        JS_SetPropertyStr(ctx, obj, "isDir", JS_NewBool(ctx, ok && S_ISDIR(st.st_mode)));
        JS_SetPropertyStr(ctx, obj, "isFile", JS_NewBool(ctx, ok && S_ISREG(st.st_mode)));
        JS_SetPropertyUint32(ctx, arr, count++, obj);
    }
    free(names);
    closedir(d);
    free(dirpath);
    return arr;
}

JSValue js_env_fs_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) {
        return JS_NewBool(ctx, 0);
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NewBool(ctx, 0);
    }
    char *path = resolve_env_fs_write_path(r, arg);
    JS_FreeCString(ctx, arg);
    if (!path) {
        return JS_NewBool(ctx, 0);
    }

    size_t len = 0;
    const char *data = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!data) {
        free(path);
        return JS_NewBool(ctx, 0);
    }
    int ok = write_file_replace(path, data, len, 0, 0) == 0;
    if (ok) conform_stamp(path);
    JS_FreeCString(ctx, data);
    free(path);
    return JS_NewBool(ctx, ok);
}

JSValue js_env_fs_write_bytes(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 2) {
        return JS_NewInt32(ctx, -1);
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NewInt32(ctx, -1);
    }
    char *path = resolve_env_fs_write_path(r, arg);
    JS_FreeCString(ctx, arg);
    if (!path) {
        return JS_NewInt32(ctx, -1);
    }

    size_t offset = 0;
    size_t len = 0;
    size_t bpe = 0;
    size_t buffer_size = 0;
    JSValue array_buffer = JS_GetTypedArrayBuffer(ctx, argv[1], &offset, &len, &bpe);
    if (JS_IsException(array_buffer)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        free(path);
        return JS_NewInt32(ctx, -1);
    }
    uint8_t *base = JS_GetArrayBuffer(ctx, &buffer_size, array_buffer);
    if (!base || offset > buffer_size || len > buffer_size - offset) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        JS_FreeValue(ctx, array_buffer);
        free(path);
        return JS_NewInt32(ctx, -1);
    }

    int wrote = -1;
    if (len <= (size_t)INT32_MAX &&
        write_file_replace(path, (const char *)base + offset, len, 0, 0) == 0) {
        wrote = (int)len;
    }
    if (wrote >= 0) conform_stamp(path);
    JS_FreeValue(ctx, array_buffer);
    free(path);
    return JS_NewInt32(ctx, wrote);
}

/* env.fs.readBytes(path[, offset, length]) -> Uint8Array | null. Binary-safe
 * read (map tiles, images); same path rule as stat: absolute as-is, else under
 * the data dir. The whole file only up to FS_READ_BYTES_MAX; with offset (and
 * an optional length, default to the end) it reads that slice of a file of any
 * size, the slice itself capped the same way (berrry.wine streams Diablo's
 * 50 MB spawn.mpq this way). A slice past the end comes back short. */
#define FS_READ_BYTES_MAX (16 * 1024 * 1024)
JSValue js_env_fs_read_bytes(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NULL;
    }
    int ranged = argc >= 2 && !JS_IsUndefined(argv[1]);
    int64_t off = 0, want = -1;
    if (ranged) {
        if (JS_ToInt64(ctx, &off, argv[1]) || off < 0) {
            return JS_NULL;
        }
        if (argc >= 3 && !JS_IsUndefined(argv[2]) && (JS_ToInt64(ctx, &want, argv[2]) || want < 0)) {
            return JS_NULL;
        }
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NULL;
    }
    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    FILE *f = path ? fopen(path, "rb") : NULL;
    free(path);
    if (!f) {
        return JS_NULL;
    }
    JSValue out = JS_NULL;
    if (fseeko(f, 0, SEEK_END) == 0) {
        int64_t size = (int64_t)ftello(f), n;
        if (!ranged) {
            n = size;
        } else {
            if (off > size) off = size;
            n = size - off;
            if (want >= 0 && want < n) n = want;
        }
        if (size >= 0 && n >= 0 && n <= FS_READ_BYTES_MAX && fseeko(f, (off_t)off, SEEK_SET) == 0) {
            uint8_t *buf = (uint8_t *)malloc(n ? (size_t)n : 1);
            if (buf && fread(buf, 1, (size_t)n, f) == (size_t)n) {
                out = js_new_uint8array(ctx, buf, (size_t)n);
            }
            free(buf);
        }
    }
    fclose(f);
    return out;
}

JSValue js_env_fs_unlink(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NewBool(ctx, 0);
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NewBool(ctx, 0);
    }
    char *path = resolve_env_fs_write_path(r, arg);
    JS_FreeCString(ctx, arg);
    if (!path) {
        return JS_NewBool(ctx, 0);
    }
    int ok = unlink(path) == 0;
    free(path);
    return JS_NewBool(ctx, ok);
}

JSValue js_env_file_exists(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) {
        return JS_NewBool(ctx, 0);
    }
    Runner *r = runner(ctx);
    const char *arg = JS_ToCString(ctx, argv[0]);
    if (!arg) {
        return JS_NewBool(ctx, 0);
    }
    char *path = resolve_env_fs_path(r, arg, 1);
    JS_FreeCString(ctx, arg);
    int ok = path_exists(path);
    free(path);
    return JS_NewBool(ctx, ok);
}

JSValue js_env_store(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic) {
    const char *props[] = { "_cache", "_cacheShared", "_scratch" };
    const char *prop = props[magic >= 0 && magic < 3 ? magic : 0];
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    const char *key = JS_ToCString(ctx, argv[0]);
    if (!key || !*key) {
        if (key) JS_FreeCString(ctx, key);
        return JS_UNDEFINED;
    }

    JSValue store = JS_GetPropertyStr(ctx, this_val, prop);
    if (!JS_IsObject(store)) {
        JS_FreeValue(ctx, store);
        store = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, (JSValue)this_val, prop, JS_DupValue(ctx, store));
    }

    JSValue out;
    if (argc >= 2) {
        JS_SetPropertyStr(ctx, store, key, JS_DupValue(ctx, argv[1]));
        out = JS_DupValue(ctx, argv[1]);
    } else {
        out = JS_GetPropertyStr(ctx, store, key);
    }

    JS_FreeValue(ctx, store);
    JS_FreeCString(ctx, key);
    return out;
}
