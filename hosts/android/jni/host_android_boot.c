/* host_android_boot.c -- see host_android_boot.h and docs/security-modes.md. */
#include "host_android_boot.h"

#include <android/asset_manager.h>
#include <android/log.h>
#include <android_native_app_glue.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <jni.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdatomic.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "boot.h"
#include "paths.h"
#include <sys/system_properties.h>

#define TAG "VibeBoot"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define PAYLOAD_ASSET "payload.tar"   /* git archive HEAD os (Makefile) */

static int g_mode = BERRRY_MODE_DEV;
static int g_screen = HAB_CODE;
static char g_reason[32] = "manual";
static int g_retry;                    /* rescue after a failed load: an edit retries */
static int g_starts;
/* Set on the glue, UI or JS thread; taken on the JS thread. */
static _Atomic int g_restart;
static long long g_loaded_at;          /* monotonic ms of the last healthy-candidate load */
static char g_err_seen[64];            /* berrry_last_error() prefix at that point */
static int g_healthy_done;
static AAssetManager *g_assets;
static char *g_info_json;

/* Dev keeps its home on /sdcard, which needs the storage permission (the
 * runtime prompt on API <= 29, All files access on 30+; the Java side,
 * VibeNativeActivity.requestStorageAccess, picks). This marker says Dev was
 * picked (chooser) or Grant tapped (rescue) and the answer is still owed; it
 * survives the process being killed while Settings is open. */
#define STORAGE_PENDING VIBE_PRIVATE_DIR "/storage-pending"
/* jni_bridge_qjs.c (its header pulls input.h, which clashes with engine.h). */
int jni_bridge_storage_access(void);
int jni_bridge_request_storage(void);

static long long now_s(void) { return (long long)time(NULL); }

static int exists(const char *path) { struct stat st; return stat(path, &st) == 0; }

/* An install from before modes existed: a Dev tree on /sdcard. */
static int existing_install(void) {
    return exists(VIBE_ROOT "/../os/lib/_stdlib.js") ||
           exists(VIBE_ROOT "/android/eink/minimal_phone/lib/_stdlib.js") ||
           exists(VIBE_ROOT "/state");
}

int hab_dev_mode(void) { return g_mode == BERRRY_MODE_DEV; }
int hab_screen(void) { return g_screen; }

void hab_startup(struct android_app *app, int cold) {
    g_assets = app && app->activity ? app->activity->assetManager : NULL;
    int m = berrry_mode_read(VIBE_PRIVATE_DIR);
    if (m == BERRRY_MODE_UNSET) {
        if (existing_install()) {
            m = BERRRY_MODE_DEV;
            berrry_mode_write(VIBE_PRIVATE_DIR, m);
            LOGI("Mode: none recorded, existing /sdcard install -> dev");
        } else {
            g_screen = HAB_CHOOSE;
            snprintf(g_reason, sizeof(g_reason), "first-launch");
            m = BERRRY_MODE_UNSET;
            LOGI("Mode: none recorded, fresh install -> chooser");
        }
    }
    g_mode = m;
    vibe_paths_init(m == BERRRY_MODE_DEV || m == BERRRY_MODE_UNSET);
    LOGI("Mode: %s, home %s", berrry_mode_name(m), vibe_home());
    if (!cold || g_screen != HAB_CODE) return;
    BerrryBootInfo bi;
    if (berrry_boot_begin(VIBE_PRIVATE_DIR, now_s(), &bi)) {
        g_screen = HAB_RESCUE;
        g_starts = bi.starts;
        snprintf(g_reason, sizeof(g_reason), "crash-loop");
        LOGE("Boot guard: %d starts without a healthy run in %ds -> rescue", bi.starts, BERRRY_BOOT_WINDOW_S);
    } else {
        g_starts = bi.starts;
    }
}

void hab_request_rescue(const char *reason) {
    if (g_screen == HAB_CHOOSE) return;   /* nothing to rescue yet */
    g_screen = HAB_RESCUE;
    g_retry = 0;
    snprintf(g_reason, sizeof(g_reason), "%s", reason ? reason : "manual");
    atomic_store(&g_restart, 1);
}

int hab_take_restart(void) {
    return atomic_exchange(&g_restart, 0) != 0;
}

int hab_retry_on_edit(void) {
    if (g_screen != HAB_RESCUE || !g_retry) return 0;
    g_screen = HAB_CODE;
    g_retry = 0;
    return 1;
}

/* ---- the shipped code: APK asset, or BERRRY_PAYLOAD_TAR (the Mac harness) -- */
typedef struct { AAsset *asset; FILE *file; } Payload;

static int payload_open(Payload *p) {
    memset(p, 0, sizeof(*p));
    if (g_assets && (p->asset = AAssetManager_open(g_assets, PAYLOAD_ASSET, AASSET_MODE_STREAMING))) return 1;
    const char *path = getenv("BERRRY_PAYLOAD_TAR");
    if (path && *path && (p->file = fopen(path, "rb"))) return 1;
    return 0;
}

static long payload_read(void *c, void *buf, size_t n) {
    Payload *p = (Payload *)c;
    if (p->asset) return AAsset_read(p->asset, buf, n);
    size_t got = fread(buf, 1, n, p->file);
    return got ? (long)got : (ferror(p->file) ? -1 : 0);
}

static void payload_close(Payload *p) {
    if (p->asset) AAsset_close(p->asset);
    if (p->file) fclose(p->file);
    memset(p, 0, sizeof(*p));
}

/* ---- agent guides (CLAUDE.md, AGENTS.md, the berrry-app skill) -------------
 * The APK carries them next to payload.tar; after a good boot the host puts them
 * in the active home. A missing guide is written. A guide this host wrote and
 * nobody edited since is updated when the APK ships a new one: the hash of what
 * was written is kept in <private>/guides/, and a file whose hash differs is
 * the user's and is left alone. A home that is a git checkout (Dev) tracks its
 * own guides, so nothing is written there: an untracked copy would make the
 * next `git pull` that adds the file refuse to run. Nothing here follows a
 * symlink. Older APKs have no guide assets. */
#define GUIDE_MAX (4 << 20)

static unsigned long long guide_hash(const unsigned char *b, size_t n) {
    unsigned long long h = 1469598103934665603ULL;   /* FNV-1a 64 */
    for (size_t i = 0; i < n; i++) { h ^= b[i]; h *= 1099511628211ULL; }
    return h ^ (unsigned long long)n;
}

static unsigned char *guide_asset(const char *asset, size_t *n) {
    Payload p = {0};
    if (g_assets) p.asset = AAssetManager_open(g_assets, asset, AASSET_MODE_STREAMING);
#ifndef __ANDROID__
    const char *base = getenv("BERRRY_GUIDE_DIR");
    if (!p.asset && base) {
        char path[PATH_MAX];
        snprintf(path, sizeof(path), "%s/%s", base, asset);
        p.file = fopen(path, "rb");
    }
#endif
    if (!p.asset && !p.file) return NULL;
    size_t cap = 65536, len = 0;
    unsigned char *buf = malloc(cap);
    long got = 0;
    while (buf && (got = payload_read(&p, buf + len, cap - len)) > 0) {
        len += (size_t)got;
        if (len == cap) {
            unsigned char *more = cap < GUIDE_MAX ? realloc(buf, cap * 2) : NULL;
            if (!more) { free(buf); buf = NULL; break; }
            buf = more; cap *= 2;
        }
    }
    payload_close(&p);
    if (buf && got < 0) { free(buf); buf = NULL; }
    *n = len;
    return buf;
}

/* 1 = read (hash in *h), 0 = no such file, -1 = something else is there. */
static int guide_file_hash(int dir, const char *name, unsigned long long *h) {
    int fd = openat(dir, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return errno == ENOENT ? 0 : -1;
    struct stat st;
    unsigned char *buf = NULL;
    int ok = fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size <= GUIDE_MAX
          && (buf = malloc(st.st_size ? (size_t)st.st_size : 1)) != NULL
          && read(fd, buf, (size_t)st.st_size) == st.st_size;
    if (ok) *h = guide_hash(buf, (size_t)st.st_size);
    free(buf);
    close(fd);
    return ok ? 1 : -1;
}

static void guide_mark_path(const char *asset, char *out, size_t n) {
    int k = snprintf(out, n, "%s/guides/", VIBE_PRIVATE_DIR);
    for (const char *c = asset; *c && k + 1 < (int)n; c++) out[k++] = *c == '/' ? '_' : *c;
    out[k < (int)n ? k : (int)n - 1] = 0;
}

static int guide_mark_get(const char *asset, unsigned long long *h) {
    char path[PATH_MAX];
    guide_mark_path(asset, path, sizeof(path));
    FILE *f = fopen(path, "r");
    if (!f) return 0;
    int ok = fscanf(f, "%llx", h) == 1;
    fclose(f);
    return ok;
}

static void guide_mark_set(const char *asset, unsigned long long h) {
    char path[PATH_MAX];
    snprintf(path, sizeof(path), "%s/guides", VIBE_PRIVATE_DIR);
    mkdir(path, 0700);
    guide_mark_path(asset, path, sizeof(path));
    FILE *f = fopen(path, "w");
    if (!f) return;
    fprintf(f, "%llx\n", h);
    fclose(f);
}

/* Write via a temp file and rename, so a crash never leaves half a guide. */
static int guide_write(int dir, const char *name, const unsigned char *b, size_t n) {
    char tmp[NAME_MAX + 1];
    snprintf(tmp, sizeof(tmp), ".%s.berrry-tmp", name);
    unlinkat(dir, tmp, 0);
    int fd = openat(dir, tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0644);
    if (fd < 0) return 0;
    int ok = write(fd, b, n) == (ssize_t)n;
    if (close(fd) != 0) ok = 0;
    if (ok && renameat(dir, tmp, dir, name) == 0) return 1;
    unlinkat(dir, tmp, 0);
    return 0;
}

static void seed_guide(int dir, const char *name, const char *asset) {
    size_t n = 0;
    unsigned char *b = guide_asset(asset, &n);
    if (!b) return;
    unsigned long long shipped = guide_hash(b, n), cur = 0, mark = 0;
    int have = guide_file_hash(dir, name, &cur);
    int marked = guide_mark_get(asset, &mark);
    if (have == 0 || (have == 1 && marked && cur == mark && cur != shipped)) {
        if (guide_write(dir, name, b, n)) guide_mark_set(asset, shipped);
        else LOGE("Failed to seed %s", asset);
    } else if (have == 1 && cur == shipped && (!marked || mark != shipped)) {
        guide_mark_set(asset, shipped);   /* same bytes as ours: ours to update */
    }
    free(b);
}

static void seed_guides(void) {
    int dir = open(vibe_home(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dir < 0) return;
    if (faccessat(dir, ".git", F_OK, AT_SYMLINK_NOFOLLOW) == 0) { close(dir); return; }
    seed_guide(dir, "CLAUDE.md", "CLAUDE.md");
    seed_guide(dir, "AGENTS.md", "AGENTS.md");
    size_t n = 0;   /* no skill asset (an older APK): make no directories */
    unsigned char *skill = guide_asset(".agents/skills/berrry-app/SKILL.md", &n);
    if (!skill) { close(dir); return; }
    free(skill);
    const char *parts[] = { ".agents", "skills", "berrry-app" };
    for (size_t i = 0; i < sizeof(parts) / sizeof(parts[0]); i++) {
        mkdirat(dir, parts[i], 0755);
        int next = openat(dir, parts[i], O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
        close(dir);
        if (next < 0) return;
        dir = next;
    }
    seed_guide(dir, "SKILL.md", ".agents/skills/berrry-app/SKILL.md");
    close(dir);
}

static int payload_available(void) {
    Payload p;
    if (!payload_open(&p)) return 0;
    payload_close(&p);
    return 1;
}

/* Extract the shipped os/ into <home>/os (home = <root>/..) via a fresh
 * sibling, moving the old tree aside. */
static int install_shipped(const char *root, char *msg, size_t n) {
    Payload p;
    if (!payload_open(&p)) { snprintf(msg, n, "this build carries no shipped code"); return 0; }
    char fresh[640], live[640], backup[640], moved[700] = "", commit[64] = "";
    char home[600];
    snprintf(home, sizeof(home), "%s", root);
    char *slash = strrchr(home, '/');
    if (slash && slash != home) *slash = '\0';
    snprintf(fresh, sizeof(fresh), "%s/os.shipped-new", home);
    snprintf(live, sizeof(live), "%s/os", home);
    snprintf(backup, sizeof(backup), "%s/rescue-backup", root);
    berrry_remove_tree(fresh);
    int files = berrry_untar(payload_read, &p, fresh, "os/", commit, sizeof(commit));
    payload_close(&p);
    if (files <= 0) {
        berrry_remove_tree(fresh);
        snprintf(msg, n, "shipped code is unreadable (%d)", files);
        return 0;
    }
    if (berrry_move_aside(live, backup, moved, sizeof(moved)) != 0) {
        berrry_remove_tree(fresh);
        snprintf(msg, n, "could not move %s aside: %s", live, strerror(errno));
        return 0;
    }
    if (rename(fresh, live) != 0) {
        snprintf(msg, n, "could not install the shipped tree: %s", strerror(errno));
        if (moved[0]) rename(moved, live);
        return 0;
    }
    snprintf(msg, n, "Shipped code %.8s installed (%d files)%s%s", commit[0] ? commit : "?", files,
             moved[0] ? "; old tree in " : "", moved);
    LOGI("%s", msg);
    return 1;
}

/* ---- rescue info --------------------------------------------------------------- */
static const char *rescue_info(void) {
    free(g_info_json);
    BerrryBootInfo bi;
    berrry_boot_read(VIBE_PRIVATE_DIR, &bi);
    char sha[48] = "", repo[512] = "", sub[512] = "";
    const char *code = vibe_platform_dir();
    if (berrry_git_head(code, sha, sizeof(sha), repo, sizeof(repo))) {
        char real[PATH_MAX];
        const char *c = realpath(code, real) ? real : code;
        size_t rl = strlen(repo);
        if (!strncmp(c, repo, rl) && c[rl] == '/') snprintf(sub, sizeof(sub), "%s", c + rl + 1);
    }
    /* Last good only means something for the repo this code tree is in. */
    int good = bi.last_good[0] && repo[0] && !strcmp(bi.last_good_repo, repo);
    char logs[600];
    snprintf(logs, sizeof(logs), "%slogs", vibe_data_dir());
    /* Storage: only the Dev home (or a chooser that may pick it) needs it.
     * -1 = no Java to ask (stock NativeActivity): assume it is there. */
    int needs = g_screen == HAB_CHOOSE || g_mode == BERRRY_MODE_DEV;
    int access = needs ? jni_bridge_storage_access() : -1;
    const char *auto_action = NULL, *notice = NULL;
    if (needs && exists(STORAGE_PENDING)) {
        if (access != 0) {
            auto_action = "dev";
        } else {
            unlink(STORAGE_PENDING);
            notice = "Dev mode needs storage access, and it was not allowed. "
                     "Allow it to use Dev, or pick Normal: it needs none.";
        }
    }
    BerrryRescueInfo info = {
        .screen = g_screen == HAB_CHOOSE ? "choose" : "rescue",
        .reason = g_reason,
        .error = berrry_last_error(),
        .mode = g_mode,
        .can_switch = 1,
        .can_reset = payload_available(),
        .retry = g_retry,
        .starts = g_starts,
        .home = vibe_home(),
        .code_root = code,
        .other_home = g_mode == BERRRY_MODE_DEV ? VIBE_NORMAL_HOME : vibe_dev_home(),
        .repo = repo[0] ? repo : NULL,
        .code_subdir = sub[0] ? sub : NULL,
        .last_good = good ? bi.last_good : NULL,
        .last_good_s = good ? bi.last_good_s : 0,
        .shipped = "the copy inside this app",
        .shell = "/system/bin/sh",
        .logs_dir = logs,
        .storage = access < 0 ? NULL : access ? "ok" : "missing",
        .notice = notice,
        .auto_action = auto_action,
    };
    g_info_json = berrry_rescue_info_json(&info);
    return g_info_json;
}

void hab_apply_options(Options *opts) {
    opts->rescue = g_screen != HAB_CODE;
    opts->rescue_info = opts->rescue ? rescue_info() : NULL;
}

static long long mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

void hab_loaded(int ok) {
    if (g_screen != HAB_CODE) { g_loaded_at = 0; return; }
    if (ok) {
        seed_guides();
        unlink(STORAGE_PENDING);   /* the code tree runs: nothing owed */
        g_loaded_at = mono_ms();
        snprintf(g_err_seen, sizeof(g_err_seen), "%s", berrry_last_error());
        return;
    }
    g_loaded_at = 0;
    g_screen = HAB_RESCUE;
    g_retry = 1;
    snprintf(g_reason, sizeof(g_reason), "load-failed");
    atomic_store(&g_restart, 1);
    LOGE("Code tree failed to load -> rescue (an edit under %s retries)", vibe_platform_dir());
}

void hab_tick(long long now_ms) {
    if (!g_loaded_at || g_healthy_done || g_screen != HAB_CODE) return;
    /* A JS error restarts the healthy clock: 60 s clean, not 60 s alive. */
    if (strncmp(g_err_seen, berrry_last_error(), sizeof(g_err_seen) - 1) != 0) {
        snprintf(g_err_seen, sizeof(g_err_seen), "%s", berrry_last_error());
        g_loaded_at = now_ms;
        return;
    }
    if (now_ms - g_loaded_at < berrry_boot_healthy_ms()) return;
    g_healthy_done = 1;
    berrry_boot_healthy(VIBE_PRIVATE_DIR, vibe_platform_dir(), now_s());
    BerrryBootInfo bi;
    berrry_boot_read(VIBE_PRIVATE_DIR, &bi);
    LOGI("Healthy start: boot guard cleared, last good %s", bi.last_good[0] ? bi.last_good : "(not a git checkout)");
}

/* ---- intent ------------------------------------------------------------------- */
int hab_intent_wants_rescue(struct android_app *app) {
    if (!app || !app->activity || !app->activity->vm) return 0;
    JNIEnv *env = NULL;
    (*app->activity->vm)->AttachCurrentThread(app->activity->vm, &env, NULL);
    if (!env) return 0;
    int want = 0;
    jobject act = app->activity->clazz;
    jclass cls = (*env)->GetObjectClass(env, act);
    jmethodID get_intent = (*env)->GetMethodID(env, cls, "getIntent", "()Landroid/content/Intent;");
    jobject intent = get_intent ? (*env)->CallObjectMethod(env, act, get_intent) : NULL;
    (*env)->DeleteLocalRef(env, cls);
    if (intent) {
        jclass icls = (*env)->GetObjectClass(env, intent);
        jmethodID has_extra = (*env)->GetMethodID(env, icls, "hasExtra", "(Ljava/lang/String;)Z");
        jmethodID get_data = (*env)->GetMethodID(env, icls, "getDataString", "()Ljava/lang/String;");
        jstring k = (*env)->NewStringUTF(env, "rescue");
        if (has_extra && (*env)->CallBooleanMethod(env, intent, has_extra, k)) want = 1;
        (*env)->DeleteLocalRef(env, k);
        jstring data = get_data ? (jstring)(*env)->CallObjectMethod(env, intent, get_data) : NULL;
        if (data) {
            const char *url = (*env)->GetStringUTFChars(env, data, NULL);
            if (url && berrry_is_rescue_link(url)) want = 1;
            if (url) (*env)->ReleaseStringUTFChars(env, data, url);
            (*env)->DeleteLocalRef(env, data);
        }
        /* Consumed: a later onNewIntent/relaunch must not re-enter rescue. */
        if (want) {
            jmethodID remove = (*env)->GetMethodID(env, icls, "removeExtra", "(Ljava/lang/String;)V");
            jmethodID set_data = (*env)->GetMethodID(env, icls, "setData", "(Landroid/net/Uri;)Landroid/content/Intent;");
            jstring rk = (*env)->NewStringUTF(env, "rescue");
            if (remove) (*env)->CallVoidMethod(env, intent, remove, rk);
            (*env)->DeleteLocalRef(env, rk);
            if (set_data) { jobject r = (*env)->CallObjectMethod(env, intent, set_data, NULL); if (r) (*env)->DeleteLocalRef(env, r); }
        }
        (*env)->DeleteLocalRef(env, icls);
        (*env)->DeleteLocalRef(env, intent);
    }
    if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
    return want;
}

/* ---- actions -------------------------------------------------------------------- */
/* After a home moves, its shell startup files still name the old home. */
static void rewrite_home_refs(const char *home, const char *from, const char *to) {
    static const char *files[] = { ".bashrc", ".profile", NULL };
    for (int i = 0; files[i]; i++) {
        char path[700];
        snprintf(path, sizeof(path), "%s/%s", home, files[i]);
        FILE *f = fopen(path, "rb");
        if (!f) continue;
        fseek(f, 0, SEEK_END);
        long len = ftell(f);
        fseek(f, 0, SEEK_SET);
        if (len <= 0 || len > (1 << 20)) { fclose(f); continue; }
        char *src = malloc((size_t)len + 1);
        size_t got = src ? fread(src, 1, (size_t)len, f) : 0;
        fclose(f);
        if (!src) continue;
        src[got] = '\0';
        size_t fl = strlen(from), tl = strlen(to), cap = got * (tl > fl ? tl / (fl ? fl : 1) + 2 : 1) + 1;
        char *out = malloc(cap), *o = out;
        int hits = 0;
        for (const char *p = src; out && *p;) {
            if (!strncmp(p, from, fl) && (size_t)(o - out) + tl < cap) { memcpy(o, to, tl); o += tl; p += fl; hits++; }
            else if ((size_t)(o - out) + 1 < cap) *o++ = *p++;
            else break;
        }
        if (out) {
            *o = '\0';
            if (hits && (f = fopen(path, "wb"))) { fputs(out, f); fclose(f); }
        }
        free(out);
        free(src);
    }
}

static int switch_mode(int to, char *msg, size_t n) {
    const char *src = vibe_home();
    char dst[600], backup[640], moved[700] = "";
    snprintf(dst, sizeof(dst), "%s", to == BERRRY_MODE_DEV ? vibe_dev_home() : VIBE_NORMAL_HOME);
    if (!strcmp(src, dst)) { snprintf(msg, n, "already there"); return 0; }
    /* What is already at the destination (the copy left by an earlier switch)
     * is kept, renamed, never merged into or deleted. */
    snprintf(backup, sizeof(backup), "%s-old", dst);
    if (berrry_move_aside(dst, backup, moved, sizeof(moved)) != 0) {
        snprintf(msg, n, "could not move %s aside: %s", dst, strerror(errno));
        return 0;
    }
    int files = 0;
    int bad = berrry_copy_tree(src, dst, &files);
    if (bad < 0 || files == 0) {
        snprintf(msg, n, "copy %s -> %s failed", src, dst);
        berrry_remove_tree(dst);
        if (moved[0]) rename(moved, dst);
        return 0;
    }
    rewrite_home_refs(dst, src, dst);
    berrry_mode_write(VIBE_PRIVATE_DIR, to);
    g_mode = to;
    vibe_paths_init(to == BERRRY_MODE_DEV);
    snprintf(msg, n, "Copied %d files to %s%s%s%s", files, dst,
             bad ? " (some skipped: symlinks/special files)" : "",
             moved[0] ? "; previous copy kept at " : "", moved);
    LOGI("Mode switch: %s", msg);
    return 1;
}

static int api_level(void) {
    char v[PROP_VALUE_MAX] = "";
    __system_property_get("ro.build.version.sdk", v);
    return atoi(v);
}

/* "storage": ask for it; the answer reopens the screen (hab_storage_result). */
static int request_storage(char *msg, size_t n) {
    if (jni_bridge_storage_access() != 0) {
        snprintf(msg, n, "Storage access is already allowed");
        return 1;
    }
    FILE *f = fopen(STORAGE_PENDING, "w");
    if (f) { fputs("dev\n", f); fclose(f); }
    if (!jni_bridge_request_storage()) {
        unlink(STORAGE_PENDING);
        snprintf(msg, n, "this build cannot ask for storage access");
        return 0;
    }
    if (api_level() >= 30)
        snprintf(msg, n, "Turn on \"Allow access to manage all files\" for Berrry OS, then go back.");
    else
        snprintf(msg, n, "Allow storage access to continue.");
    LOGI("Storage: asked (API %d)", api_level());
    return 1;
}

void hab_storage_result(int granted) {
    LOGI("Storage access %s", granted ? "granted" : "refused");
    /* Reopen the chooser/rescue: rescue_info turns the marker into the
     * automatic Dev step (granted) or a notice (refused). */
    if (g_screen != HAB_CODE && exists(STORAGE_PENDING)) atomic_store(&g_restart, 1);
}

static int choose_mode(int to, char *msg, size_t n) {
    if (to == BERRRY_MODE_DEV && jni_bridge_storage_access() == 0) {
        snprintf(msg, n, "Dev mode needs storage access (Normal needs none)");
        return 0;
    }
    unlink(STORAGE_PENDING);
    vibe_paths_init(to == BERRRY_MODE_DEV);
    char stdlib[700];
    snprintf(stdlib, sizeof(stdlib), "%s/lib/_stdlib.js", vibe_platform_dir());
    if (!exists(stdlib)) {
        char ok_msg[512];
        if (!install_shipped(vibe_root(), ok_msg, sizeof(ok_msg)) && to == BERRRY_MODE_NORMAL) {
            vibe_paths_init(1);
            snprintf(msg, n, "Normal mode needs code: %s", ok_msg);
            return 0;
        }
        /* Dev without a shipped copy: install-berrry.sh pushes one; the
         * load-failed rescue retries on the first file it writes. */
    }
    char dir[640];
    snprintf(dir, sizeof(dir), "%s/state", vibe_root());
    mkdir(vibe_home(), 0755);
    mkdir(vibe_root(), 0755);
    mkdir(dir, 0755);
    snprintf(dir, sizeof(dir), "%s/data", vibe_root());
    mkdir(dir, 0755);
    berrry_mode_write(VIBE_PRIVATE_DIR, to);
    g_mode = to;
    snprintf(msg, n, "%s mode", to == BERRRY_MODE_DEV ? "Dev" : "Normal");
    return 1;
}

static int save_logs(char *msg, size_t n) {
    char dir[640], path[700];
    snprintf(dir, sizeof(dir), "%slogs", vibe_data_dir());
    mkdir(vibe_data_dir(), 0755);
    mkdir(dir, 0755);
    time_t t = time(NULL);
    struct tm tm;
    localtime_r(&t, &tm);
    snprintf(path, sizeof(path), "%s/rescue-%04d%02d%02d-%02d%02d%02d.txt", dir, tm.tm_year + 1900,
             tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec);
    FILE *f = fopen(path, "w");
    if (!f) { snprintf(msg, n, "cannot write %s: %s", path, strerror(errno)); return 0; }
    fprintf(f, "Berrry OS rescue report\nmode: %s\nhome: %s\ncode: %s\nreason: %s\n\nlast JS error:\n%s\n\n",
            berrry_mode_name(g_mode), vibe_home(), vibe_platform_dir(), g_reason, berrry_last_error());
    fprintf(f, "rescue info:\n%s\n\nboot guard:\n", g_info_json ? g_info_json : "{}");
    char gp[600];
    snprintf(gp, sizeof(gp), "%s/boot-guard", VIBE_PRIVATE_DIR);
    FILE *g = fopen(gp, "r");
    if (g) { char line[512]; while (fgets(line, sizeof(line), g)) fputs(line, f); fclose(g); }
    fputs("\nlogcat (last 3000 lines):\n", f);
    fflush(f);
    FILE *lc = popen("logcat -d -t 3000 2>&1", "r");
    if (lc) {
        char buf[4096];
        size_t got;
        while ((got = fread(buf, 1, sizeof(buf), lc)) > 0) fwrite(buf, 1, got, f);
        pclose(lc);
    }
    fclose(f);
    snprintf(msg, n, "Saved %s", path);
    return 1;
}

int hab_rescue_action(const char *action, const char *arg, char *msg, size_t n) {
    if (!action) return 0;
    int to = arg && !strcmp(arg, "normal") ? BERRRY_MODE_NORMAL : BERRRY_MODE_DEV;
    if (!strcmp(action, "restart")) {
        berrry_boot_clear(VIBE_PRIVATE_DIR);
        g_screen = HAB_CODE;
        g_retry = 0;
        atomic_store(&g_restart, 1);
        snprintf(msg, n, "Starting");
        return 1;
    }
    if (!strcmp(action, "enter")) {
        hab_request_rescue(arg && *arg ? arg : "manual");
        snprintf(msg, n, "Opening rescue");
        return 1;
    }
    if (!strcmp(action, "choose")) {
        if (!choose_mode(to, msg, n)) return 0;
        berrry_boot_clear(VIBE_PRIVATE_DIR);
        g_screen = HAB_CODE;
        atomic_store(&g_restart, 1);
        return 1;
    }
    if (!strcmp(action, "mode")) {
        if (!arg) { snprintf(msg, n, "mode needs normal|dev"); return 0; }
        if (to == BERRRY_MODE_NORMAL && g_mode == BERRRY_MODE_DEV &&
            jni_bridge_storage_access() == 0) {
            /* The Dev home on /sdcard is unreadable without storage access,
             * so there is nothing to copy: start Normal from the shipped
             * code (or an earlier Normal home) and leave /sdcard untouched. */
            if (!choose_mode(BERRRY_MODE_NORMAL, msg, n)) return 0;
            snprintf(msg, n, "Normal mode (Dev files on /sdcard not copied: no storage access)");
        } else if (!switch_mode(to, msg, n)) return 0;
        berrry_boot_clear(VIBE_PRIVATE_DIR);
        g_screen = HAB_CODE;
        atomic_store(&g_restart, 1);
        return 1;
    }
    if (!strcmp(action, "reset")) {
        if (!install_shipped(vibe_root(), msg, n)) return 0;
        berrry_boot_clear(VIBE_PRIVATE_DIR);
        g_screen = HAB_CODE;
        atomic_store(&g_restart, 1);
        return 1;
    }
    if (!strcmp(action, "logs")) return save_logs(msg, n);
    if (!strcmp(action, "storage")) return request_storage(msg, n);
    snprintf(msg, n, "unknown action %s", action);
    return 0;
}
