// Virtual path namespace for iOS tools: see berrry_vfs.h.
#include "berrry_vfs.h"
#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <pthread.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

#define HOME_SUFFIX "/Library/Application Support/home"
#define HOME_VIRTUAL "/home/berrry"
#define APP_VIRTUAL "/opt/berrry/app"

// Top-level names of a data container; /<name> maps to <container>/<name>.
static const char *const container_roots[] = {"Documents", "Library", "tmp", "SystemData"};

static struct {
    int active, configured;
    char container[PATH_MAX]; // without /private
    size_t container_len;
    size_t parent_len;        // container up to the slash before its UUID
    char bundle[PATH_MAX];    // without /private
    size_t bundle_len;
    size_t bundle_parent_len; // bundle up to the slash before its UUID
    const char *bundle_name;  // "Berrry.app"
} vfs;

static const char *strip_private(const char *path) {
    return strncmp(path, "/private/var/", 13) ? path : path + 8;
}

// Length of the parent of a "<dir>/<UUID>" root when the UUID looks like one,
// else 0 (no stale-UUID matching for it, e.g. a Mac test directory).
static size_t uuid_parent(const char *root, size_t len) {
    if (len < 38 || root[len - 37] != '/') return 0;
    for (size_t i = len - 36; i < len; i++) {
        size_t k = i - (len - 36);
        if (k == 8 || k == 13 || k == 18 || k == 23) { if (root[i] != '-') return 0; }
        else if (!isxdigit((unsigned char)root[i])) return 0;
    }
    return len - 37;
}

static void set_root(char *dst, size_t *len, const char *src) {
    dst[0] = 0;
    *len = 0;
    if (!src || !*src) return;
    src = strip_private(src);
    size_t n = strlen(src);
    while (n > 1 && src[n - 1] == '/') n--;
    if (n >= PATH_MAX) return;
    memcpy(dst, src, n);
    dst[n] = 0;
    *len = n;
}

void berrry_vfs_init(const char *container, const char *bundle) {
    set_root(vfs.container, &vfs.container_len, container);
    set_root(vfs.bundle, &vfs.bundle_len, bundle);
    vfs.parent_len = uuid_parent(vfs.container, vfs.container_len);
    vfs.bundle_name = NULL;
    vfs.bundle_parent_len = 0;
    if (vfs.bundle_len) {
        // <parent>/<UUID>/Berrry.app
        char *name = strrchr(vfs.bundle, '/');
        vfs.bundle_name = name + 1;
        vfs.bundle_parent_len = uuid_parent(vfs.bundle, (size_t)(name - vfs.bundle));
    }
    vfs.active = vfs.container_len > 0;
    vfs.configured = 1;
}

// confstr and _NSGetExecutablePath as libSystem has them: in an image with
// the libc stand-ins (berrry_vfs_libc.c) the plain names report virtually.
#ifdef BERRRY_VFS_REAL_HOOKS
static size_t berrry_vfs_real_confstr(int name, char *buf, size_t size);
static int berrry_vfs_real_executable(char *buf, uint32_t *size);
#else
#define berrry_vfs_real_confstr confstr
#define berrry_vfs_real_executable _NSGetExecutablePath
#endif

static void auto_init(void) {
    if (vfs.configured) return;
    char temp[PATH_MAX], exe[PATH_MAX];
    size_t n = berrry_vfs_real_confstr(_CS_DARWIN_USER_TEMP_DIR, temp, sizeof temp);
    if (!n || n > sizeof temp) return;
    size_t len = strlen(temp);
    while (len > 1 && temp[len - 1] == '/') temp[--len] = 0;
    // <container>/tmp, and only an app data container.
    if (len < 4 || strcmp(temp + len - 4, "/tmp") || !strstr(temp, "/Containers/Data/Application/")) return;
    temp[len - 4] = 0;
    uint32_t size = sizeof exe;
    int got = berrry_vfs_real_executable(exe, &size);
    char *slash = got ? NULL : strrchr(exe, '/');
    if (slash) *slash = 0;
    berrry_vfs_init(temp, slash ? exe : NULL);
}
void berrry_vfs_auto_init(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    if (!vfs.configured) pthread_once(&once, auto_init);
}

int berrry_vfs_active(void) { berrry_vfs_auto_init(); return vfs.active; }

static int boundary(char c) { return c == 0 || c == '/'; }

// If `path` (already without /private) is inside the root `root`, or inside a
// sibling with another UUID (`parent_len` > 0), returns the rest after the
// root ("" or "/..."), else NULL. `name` is a fixed last component that
// follows the UUID (the bundle's "Berrry.app").
static const char *inside(const char *path, const char *root, size_t len, size_t parent_len, const char *name) {
    if (!len) return NULL;
    if (!strncmp(path, root, len) && boundary(path[len])) return path + len;
    if (!parent_len || strncmp(path, root, parent_len + 1)) return NULL;
    const char *uuid = path + parent_len + 1;
    if (strnlen(uuid, 36) < 36) return NULL;
    char candidate[PATH_MAX];
    if (parent_len + 37 >= sizeof candidate) return NULL;
    memcpy(candidate, path, parent_len + 37);
    candidate[parent_len + 37] = 0;
    if (!uuid_parent(candidate, parent_len + 37)) return NULL;
    const char *rest = uuid + 36;
    if (name) {
        size_t n = strlen(name);
        if (rest[0] != '/' || strncmp(rest + 1, name, n) || !boundary(rest[1 + n])) return NULL;
        rest += 1 + n;
    }
    return boundary(rest[0]) ? rest : NULL;
}

static const char *put(char *buf, size_t size, const char *a, size_t alen, const char *b) {
    size_t blen = strlen(b);
    if (alen + blen + 1 > size) { errno = ENAMETOOLONG; return NULL; }
    memmove(buf + alen, b, blen + 1); // b may live in buf
    memcpy(buf, a, alen);
    return buf;
}

// Lexical normalization of an absolute path: //, /./ and /../ collapse.
static int normalize(const char *path, char *out, size_t size) {
    size_t n = 0;
    out[n++] = '/';
    const char *p = path;
    while (*p) {
        while (*p == '/') p++;
        const char *s = p;
        while (*p && *p != '/') p++;
        size_t len = (size_t)(p - s);
        if (!len || (len == 1 && s[0] == '.')) continue;
        if (len == 2 && s[0] == '.' && s[1] == '.') {
            while (n > 1 && out[n - 1] != '/') n--;
            if (n > 1) n--;
            continue;
        }
        if (n + len + 2 > size) return -1;
        if (out[n - 1] != '/') out[n++] = '/';
        memcpy(out + n, s, len);
        n += len;
    }
    if (n > 1 && out[n - 1] == '/') n--;
    out[n] = 0;
    return 0;
}

// The real path for a virtual one, or NULL when `p` (normalized) is not in a
// mount.
static const char *map_virtual(const char *p, char *buf, size_t size) {
    size_t hl = sizeof HOME_VIRTUAL - 1;
    if (!strncmp(p, HOME_VIRTUAL, hl) && boundary(p[hl])) {
        char head[PATH_MAX];
        size_t n = vfs.container_len + sizeof HOME_SUFFIX - 1;
        if (n >= sizeof head) { errno = ENAMETOOLONG; return NULL; }
        memcpy(head, vfs.container, vfs.container_len);
        memcpy(head + vfs.container_len, HOME_SUFFIX, sizeof HOME_SUFFIX);
        return put(buf, size, head, n, p + hl);
    }
    size_t al = sizeof APP_VIRTUAL - 1;
    if (vfs.bundle_len && !strncmp(p, APP_VIRTUAL, al) && boundary(p[al]))
        return put(buf, size, vfs.bundle, vfs.bundle_len, p + al);
    for (size_t i = 0; i < sizeof container_roots / sizeof *container_roots; i++) {
        size_t rl = strlen(container_roots[i]);
        if (p[0] == '/' && !strncmp(p + 1, container_roots[i], rl) && boundary(p[1 + rl]))
            return put(buf, size, vfs.container, vfs.container_len, p);
    }
    return NULL;
}

static int is_mount_component(const char *path) {
    const char *s = path;
    while (*s == '/') s++;
    const char *e = s;
    while (*e && *e != '/') e++;
    size_t len = (size_t)(e - s);
    if (len == 4 && !strncmp(s, "home", 4)) return 1;
    if (len == 3 && !strncmp(s, "opt", 3)) return 1;
    for (size_t i = 0; i < sizeof container_roots / sizeof *container_roots; i++)
        if (len == strlen(container_roots[i]) && !strncmp(s, container_roots[i], len)) return 1;
    return 0;
}

const char *berrry_vfs_to_real(const char *path, char *buf, size_t size) {
    berrry_vfs_auto_init();
    if (!path || path[0] != '/' || !vfs.active) return path;
    const char *bare = strip_private(path);
    // A real path: the current container passes, a stale one moves here.
    const char *rest = inside(bare, vfs.container, vfs.container_len, vfs.parent_len, NULL);
    if (rest) {
        if (!strncmp(bare, vfs.container, vfs.container_len) && boundary(bare[vfs.container_len])) return path;
        return put(buf, size, vfs.container, vfs.container_len, rest);
    }
    rest = inside(bare, vfs.bundle, vfs.bundle_len, vfs.bundle_parent_len, vfs.bundle_name);
    if (rest) {
        if (!strncmp(bare, vfs.bundle, vfs.bundle_len) && boundary(bare[vfs.bundle_len])) return path;
        return put(buf, size, vfs.bundle, vfs.bundle_len, rest);
    }
    if (!is_mount_component(path)) return path;
    char norm[PATH_MAX];
    if (normalize(path, norm, sizeof norm)) { errno = ENAMETOOLONG; return NULL; }
    errno = 0;
    const char *mapped = map_virtual(norm, buf, size);
    if (mapped || errno == ENAMETOOLONG) return mapped;
    // Went through a virtual directory and left it ("/Documents/../usr"):
    // the lexical result is the only meaning it has.
    if (!strcmp(norm, path)) return path;
    return put(buf, size, "", 0, norm);
}

const char *berrry_vfs_to_virtual(const char *path, char *buf, size_t size) {
    berrry_vfs_auto_init();
    if (!path || path[0] != '/' || !vfs.active) return path;
    const char *bare = strip_private(path);
    const char *rest = inside(bare, vfs.container, vfs.container_len, vfs.parent_len, NULL);
    if (rest) {
        size_t hl = sizeof HOME_SUFFIX - 1;
        if (!strncmp(rest, HOME_SUFFIX, hl) && boundary(rest[hl]))
            return put(buf, size, HOME_VIRTUAL, sizeof HOME_VIRTUAL - 1, rest + hl);
        return put(buf, size, "", 0, *rest ? rest : "/");
    }
    rest = inside(bare, vfs.bundle, vfs.bundle_len, vfs.bundle_parent_len, vfs.bundle_name);
    if (rest) return put(buf, size, APP_VIRTUAL, sizeof APP_VIRTUAL - 1, rest);
    return path;
}
