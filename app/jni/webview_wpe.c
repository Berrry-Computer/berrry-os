/*
 * webview_wpe.c — WPE WebKit-based browser engine for Vibe OS.
 *
 * Replaces the Java WebView (webview.c + WebViewBridge.java) with
 * WPE WebKit running natively. Same webview.h API.
 *
 * Architecture:
 *   - GMainLoop runs on a dedicated pthread (all WebKit API calls here)
 *   - WPE renders via EGL into AHardwareBuffer
 *   - Commit callback locks the buffer, reads pixels, dithers, converts
 *   - Main thread polls g_pixels_dirty via webview_pump()
 */

#include "webview.h"
#include "jni_bridge.h"
#include "paths.h"
#include <android/log.h>
#include <android/hardware_buffer.h>
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <pthread.h>
#include <math.h>
#include <time.h>
#include <unistd.h>
#include <dlfcn.h>
#include <poll.h>
#include <signal.h>
#include <sys/wait.h>

/* WPE headers — symbols resolved at runtime via RTLD_GLOBAL preload */
#define __WPE_H_INSIDE__
#include <wpe/wpe.h>
#undef __WPE_H_INSIDE__
#include <wpe-android/view-backend.h>
#include <wpe/webkit.h>

/* GLib types — minimal forward declarations to avoid pulling in full glib.h */
#include <glib.h>
#include <glib-object.h>

#define TAG "VibeWPE"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

/* stb_image_write — implementation is in another TU, just declare */
#include "stb_image_write.h"

static void dump_buffer_as_png(const uint8_t* rgba, int w, int h, int stride_px, int frame_num) {
    char path[256];
    snprintf(path, sizeof(path), "/sdcard/scratch/wpe_frame_%d.png", frame_num);
    uint8_t* buf = (uint8_t*)malloc(w * h * 4);
    if (!buf) return;
    for (int y = 0; y < h; y++)
        memcpy(buf + y * w * 4, rgba + y * stride_px * 4, w * 4);
    stbi_write_png(path, w, h, 4, buf, w * 4);
    free(buf);
    LOGI("Dumped frame %d to %s", frame_num, path);
}

/* ---- Internal state ---- */

static struct {
    int inited;
    pthread_t glib_thread;
    GMainLoop* main_loop;
    GMainContext* main_context;

    WPEAndroidViewBackend* view_backend;
    struct wpe_view_backend* wpe_backend;
    WebKitWebView* web_view;
    WebKitInputMethodContext* input_method_context;
    int input_method_active;

    /* Pixel buffer — written from GLib thread, read from main thread */
    uint32_t* pixels;
    pthread_mutex_t pixel_lock;
    int pixels_dirty;

    /* State — updated from GLib thread signal callbacks */
    int is_loading;
    int is_ready;
    char title[256];
    char url[1024];
    int view_height;
    GSource* load_timeout;  /* 15s fallback if LOAD_FINISHED never fires */
    int current_page;
    int total_pages;
    int content_height;

    /* Init synchronization */
    pthread_mutex_t init_lock;
    pthread_cond_t init_cond;
    int init_done;
} g_wpe;

static uint32_t s_commit_seq = 0;

typedef struct _VibeInputMethodContext VibeInputMethodContext;
typedef struct _VibeInputMethodContextClass VibeInputMethodContextClass;

struct _VibeInputMethodContext {
    WebKitInputMethodContext parent_instance;
};

struct _VibeInputMethodContextClass {
    WebKitInputMethodContextClass parent_class;
};

G_DEFINE_TYPE(VibeInputMethodContext, vibe_input_method_context, WEBKIT_TYPE_INPUT_METHOD_CONTEXT)

static void vibe_input_method_context_notify_focus_in(WebKitInputMethodContext* context) {
    (void)context;
    g_wpe.input_method_active = 1;
    LOGI("Input method focus in");
}

static void vibe_input_method_context_notify_focus_out(WebKitInputMethodContext* context) {
    (void)context;
    g_wpe.input_method_active = 0;
    LOGI("Input method focus out");
}

static void vibe_input_method_context_class_init(VibeInputMethodContextClass* klass) {
    WebKitInputMethodContextClass* input_method_class = WEBKIT_INPUT_METHOD_CONTEXT_CLASS(klass);
    input_method_class->notify_focus_in = vibe_input_method_context_notify_focus_in;
    input_method_class->notify_focus_out = vibe_input_method_context_notify_focus_out;
}

static void vibe_input_method_context_init(VibeInputMethodContext* self) {
    (void)self;
}

/* ---- Time helper ---- */

static uint32_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint32_t)(ts.tv_sec * 1000 + ts.tv_nsec / 1000000);
}

/* ---- Pixel conversion with Atkinson dithering ---- */

/* sRGB linearization LUT (8-bit → 0-65535 linear) */
static uint16_t srgb_lut[256];
/* Linear luminance → perceptual lightness (CIE L*) LUT */
static uint8_t lstar_lut[65536];
static int lut_inited = 0;

static void init_luts(void) {
    if (lut_inited) return;
    for (int i = 0; i < 256; i++) {
        double s = i / 255.0;
        double lin = (s <= 0.04045) ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4);
        srgb_lut[i] = (uint16_t)(lin * 65535.0 + 0.5);
    }
    for (int i = 0; i < 65536; i++) {
        double y = i / 65535.0;
        double lstar = (y <= 0.008856) ? y * 903.3 : 116.0 * pow(y, 1.0/3.0) - 16.0;
        int v = (int)(lstar * 255.0 / 100.0 + 0.5);
        lstar_lut[i] = (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
    }
    lut_inited = 1;
}

static void convert_pixels_dithered(const uint8_t* src, uint32_t* dst,
                                     int w, int h, uint32_t stride_pixels) {
    init_luts();

    /* Helper: composite premultiplied RGBA over white, return unpremultiplied RGB */
    #define COMP_WHITE(c, a) ((a) == 0 ? 255 : (a) == 255 ? (c) : \
        (uint8_t)((int)(c) + (int)(255 - (a)) > 255 ? 255 : (int)(c) + (int)(255 - (a))))

    /* Error buffer: current row + next row */
    int16_t* err = (int16_t*)calloc(w * (h + 2), sizeof(int16_t));
    if (!err) {
        /* Fallback: simple threshold */
        for (int y = 0; y < h && y < WEBVIEW_PX_H; y++) {
            for (int x = 0; x < w && x < WEBVIEW_PX_W; x++) {
                int si = (y * stride_pixels + x) * 4;
                uint8_t a = src[si+3];
                uint8_t r = COMP_WHITE(src[si], a);
                uint8_t g = COMP_WHITE(src[si+1], a);
                uint8_t b = COMP_WHITE(src[si+2], a);
                /* Perceptual luminance */
                uint16_t lin = (uint16_t)((srgb_lut[r] * 2126 + srgb_lut[g] * 7152 + srgb_lut[b] * 722) / 10000);
                uint8_t lum = lstar_lut[lin];
                dst[y * WEBVIEW_PX_W + x] = 0xFF000000 | (lum << 16) | (lum << 8) | lum;
            }
        }
        return;
    }

    for (int y = 0; y < h && y < WEBVIEW_PX_H; y++) {
        for (int x = 0; x < w && x < WEBVIEW_PX_W; x++) {
            int si = (y * stride_pixels + x) * 4;
            uint8_t a = src[si+3];
            uint8_t r = COMP_WHITE(src[si], a);
            uint8_t g = COMP_WHITE(src[si+1], a);
            uint8_t b = COMP_WHITE(src[si+2], a);
            uint16_t lin = (uint16_t)((srgb_lut[r] * 2126 + srgb_lut[g] * 7152 + srgb_lut[b] * 722) / 10000);
            int lum = lstar_lut[lin] + err[y * w + x];

            /* Quantize to 8 levels */
            int q = ((lum * 7 + 128) / 255) * 255 / 7;
            if (q < 0) q = 0;
            if (q > 255) q = 255;

            int e = (lum - q) / 8;  /* Atkinson: 6/8 distributed */

            /* Atkinson kernel: right, right+1, below-left, below, below+1, two-below */
            if (x + 1 < w) err[y * w + x + 1] += e;
            if (x + 2 < w) err[y * w + x + 2] += e;
            if (y + 1 < h) {
                if (x > 0)     err[(y+1) * w + x - 1] += e;
                               err[(y+1) * w + x]     += e;
                if (x + 1 < w) err[(y+1) * w + x + 1] += e;
            }
            if (y + 2 < h) err[(y+2) * w + x] += e;

            uint8_t v = (uint8_t)q;
            /* ABGR format */
            dst[y * WEBVIEW_PX_W + x] = 0xFF000000 | (v << 16) | (v << 8) | v;
        }
    }
    free(err);
}

/* ---- Commit buffer callback (called on GLib thread) ---- */

static void on_commit_buffer(void* ctx, WPEAndroidBuffer* buffer, int fence_fd) {
    (void)ctx;

    AHardwareBuffer* ahb = WPEAndroidBuffer_getAHardwareBuffer(buffer);
    if (!ahb) goto release;

    /* Wait for GPU rendering to finish */
    if (fence_fd >= 0) {
        struct pollfd pfd = { .fd = fence_fd, .events = POLLIN };
        int pr = poll(&pfd, 1, 3000); /* 3s timeout */
        static int fence_log = 0;
        if (fence_log < 5) {
            LOGI("Fence wait: fd=%d poll=%d revents=0x%x", fence_fd, pr, pfd.revents);
            fence_log++;
        }
        close(fence_fd);
    } else {
        static int no_fence_log = 0;
        if (no_fence_log < 3) {
            LOGI("No fence fd (fd=%d)", fence_fd);
            no_fence_log++;
        }
    }

    /* Lock buffer for CPU read */
    void* raw_pixels = NULL;
    int ret = AHardwareBuffer_lock(ahb, AHARDWAREBUFFER_USAGE_CPU_READ_OFTEN,
                                    -1, NULL, &raw_pixels);
    if (ret == 0 && raw_pixels) {
        AHardwareBuffer_Desc desc;
        AHardwareBuffer_describe(ahb, &desc);
        s_commit_seq++;

        static int log_count = 0;
        /* On-demand dump: touch /sdcard/scratch/dump_wpe to trigger */
        int demand_dump = (access("/sdcard/scratch/dump_wpe", F_OK) == 0);
        if (demand_dump) {
            unlink("/sdcard/scratch/dump_wpe");
            log_count = 0; /* reset so we dump */
        }
        int suspicious_geometry = desc.width != WEBVIEW_PX_W || desc.height != WEBVIEW_PX_H || desc.stride != WEBVIEW_PX_W;
        if (suspicious_geometry || (s_commit_seq % 30) == 0) {
            LOGI("Buffer[%u]: %ux%u stride=%u format=0x%x usage=0x%llx fence_fd=%d suspicious=%d",
                 s_commit_seq, desc.width, desc.height, desc.stride, desc.format,
                 (unsigned long long)desc.usage, fence_fd, suspicious_geometry);
        }
        if (suspicious_geometry || log_count < 10) {
            LOGI("Buffer detail[%u]: %ux%u stride=%u format=0x%x usage=0x%llx fence_fd=%d",
                 s_commit_seq,
                 desc.width, desc.height, desc.stride, desc.format,
                 (unsigned long long)desc.usage, fence_fd);
            /* Dump pixels at different offsets to see if any row has data */
            const uint8_t* p = (const uint8_t*)raw_pixels;
            int mid_y = desc.height / 2;
            int mid_off = (mid_y * desc.stride) * 4;
            LOGI("Row 0: %02x%02x%02x%02x %02x%02x%02x%02x %02x%02x%02x%02x %02x%02x%02x%02x",
                 p[0],p[1],p[2],p[3], p[4],p[5],p[6],p[7], p[8],p[9],p[10],p[11], p[12],p[13],p[14],p[15]);
            LOGI("Row %d: %02x%02x%02x%02x %02x%02x%02x%02x %02x%02x%02x%02x %02x%02x%02x%02x",
                 mid_y, p[mid_off],p[mid_off+1],p[mid_off+2],p[mid_off+3],
                 p[mid_off+4],p[mid_off+5],p[mid_off+6],p[mid_off+7],
                 p[mid_off+8],p[mid_off+9],p[mid_off+10],p[mid_off+11],
                 p[mid_off+12],p[mid_off+13],p[mid_off+14],p[mid_off+15]);
            /* Count non-zero pixels */
            int nonzero = 0;
            for (int i = 0; i < (int)(desc.width * desc.height * 4); i += 4) {
                int off = ((i/4) / desc.width) * desc.stride * 4 + ((i/4) % desc.width) * 4;
                if (p[off] || p[off+1] || p[off+2] || p[off+3]) nonzero++;
            }
            LOGI("Non-zero pixels: %d / %d", nonzero, desc.width * desc.height);
            dump_buffer_as_png((const uint8_t*)raw_pixels, desc.width, desc.height, desc.stride, log_count);
            log_count++;
        }

        pthread_mutex_lock(&g_wpe.pixel_lock);
        convert_pixels_dithered((const uint8_t*)raw_pixels, g_wpe.pixels,
                                 desc.width, desc.height, desc.stride);
        g_wpe.pixels_dirty = 1;
        pthread_mutex_unlock(&g_wpe.pixel_lock);
    } else {
        LOGE("AHardwareBuffer_lock failed: %d", ret);
    }

    AHardwareBuffer_unlock(ahb, NULL);

release:
    WPEAndroidViewBackend_dispatchReleaseBuffer(g_wpe.view_backend, buffer);
    WPEAndroidViewBackend_dispatchFrameComplete(g_wpe.view_backend);
}

/* ---- GLib signal callbacks ---- */

static void cancel_load_timeout(void) {
    if (g_wpe.load_timeout) {
        g_source_destroy(g_wpe.load_timeout);
        g_source_unref(g_wpe.load_timeout);
        g_wpe.load_timeout = NULL;
    }
}

static void finish_load(WebKitWebView* web_view) {
    cancel_load_timeout();
    g_wpe.is_loading = 0;
    g_wpe.is_ready = 1;
    const char* title = webkit_web_view_get_title(web_view);
    if (title) {
        strncpy(g_wpe.title, title, sizeof(g_wpe.title) - 1);
        g_wpe.title[sizeof(g_wpe.title) - 1] = '\0';
    }
    const char* uri = webkit_web_view_get_uri(web_view);
    if (uri) {
        strncpy(g_wpe.url, uri, sizeof(g_wpe.url) - 1);
        g_wpe.url[sizeof(g_wpe.url) - 1] = '\0';
    }
}

static gboolean on_load_timeout(gpointer data) {
    (void)data;
    LOGI("Load timeout (15s) — forcing ready state");
    g_wpe.load_timeout = NULL; /* source is being removed */
    if (g_wpe.web_view && g_wpe.is_loading) {
        finish_load(g_wpe.web_view);
    }
    return G_SOURCE_REMOVE;
}

static void start_load_timeout(void) {
    cancel_load_timeout();
    GSource* src = g_timeout_source_new(15000);
    g_source_set_callback(src, on_load_timeout, NULL, NULL);
    g_source_attach(src, g_wpe.main_context);
    g_wpe.load_timeout = src;
}

static void on_load_changed(WebKitWebView* web_view, WebKitLoadEvent event, void* data) {
    (void)data;
    switch (event) {
        case WEBKIT_LOAD_STARTED:
            g_wpe.is_loading = 1;
            g_wpe.is_ready = 0;
            start_load_timeout();
            break;
        case WEBKIT_LOAD_COMMITTED:
            break;
        case WEBKIT_LOAD_FINISHED:
            finish_load(web_view);
            LOGI("Page loaded: %s", g_wpe.url);
            break;
        default:
            break;
    }
}

static gboolean on_web_process_terminated(WebKitWebView* web_view, WebKitWebProcessTerminationReason reason, void* data) {
    (void)data;
    const char* reason_str = (reason == WEBKIT_WEB_PROCESS_CRASHED) ? "crashed" : "exceeded memory limit";
    LOGE("WebProcess %s — forcing ready state", reason_str);
    cancel_load_timeout();
    g_wpe.is_loading = 0;
    g_wpe.is_ready = 1;
    /* Reap any zombie children */
    while (waitpid(-1, NULL, WNOHANG) > 0) {}
    return FALSE;
}

static void on_title_changed(WebKitWebView* web_view, GParamSpec* pspec, void* data) {
    (void)pspec; (void)data;
    const char* title = webkit_web_view_get_title(web_view);
    if (title) {
        strncpy(g_wpe.title, title, sizeof(g_wpe.title) - 1);
        g_wpe.title[sizeof(g_wpe.title) - 1] = '\0';
    }
}

static void on_uri_changed(WebKitWebView* web_view, GParamSpec* pspec, void* data) {
    (void)pspec; (void)data;
    const char* uri = webkit_web_view_get_uri(web_view);
    if (uri) {
        strncpy(g_wpe.url, uri, sizeof(g_wpe.url) - 1);
        g_wpe.url[sizeof(g_wpe.url) - 1] = '\0';
    }
}

/* ---- Process provider (subprocess launcher) ---- */

/* Discover the APK native lib directory at runtime */
static char s_apk_lib_dir[512] = {0};

static const char* get_apk_lib_dir(void) {
    if (s_apk_lib_dir[0]) return s_apk_lib_dir;

    /* Read /proc/self/maps to find where libWPEWebKit-2.0.so is loaded from */
    FILE* f = fopen("/proc/self/maps", "r");
    if (!f) return NULL;

    char line[1024];
    while (fgets(line, sizeof(line), f)) {
        char* p = strstr(line, "/libWPEWebKit-2.0.so");
        if (p) {
            /* Extract the directory path */
            char* path_start = strchr(line, '/');
            if (path_start && p > path_start) {
                size_t len = p - path_start;
                if (len < sizeof(s_apk_lib_dir)) {
                    memcpy(s_apk_lib_dir, path_start, len);
                    s_apk_lib_dir[len] = '\0';
                }
            }
            break;
        }
    }
    fclose(f);
    return s_apk_lib_dir[0] ? s_apk_lib_dir : NULL;
}

static int64_t vibe_process_launch(void* backend, enum wpe_process_type type, void* user_data) {
    (void)backend;
    char** options = (char**)user_data;
    if (!options || !options[0] || !options[1])
        return -1;

    const char* type_name = (type == WPE_PROCESS_TYPE_WEB) ? "WebProcess" :
                            (type == WPE_PROCESS_TYPE_NETWORK) ? "NetworkProcess" : "Unknown";
    const char* lib_name = (type == WPE_PROCESS_TYPE_WEB) ? "libWPEWebProcess.so" :
                           (type == WPE_PROCESS_TYPE_NETWORK) ? "libWPENetworkProcess.so" : NULL;

    if (!lib_name) {
        LOGE("Unknown process type %d", type);
        return -1;
    }

    const char* lib_dir = get_apk_lib_dir();
    if (!lib_dir) {
        LOGE("Cannot find APK lib directory");
        return -1;
    }

    /* Parse options */
    long long proc_id = strtoll(options[0], NULL, 10);
    int fd = atoi(options[1]);
    int proc_type = (type == WPE_PROCESS_TYPE_WEB) ? 0 : 1;

    LOGI("Launching %s via Service: id=%lld, fd=%d", type_name, proc_id, fd);

    /* Call Java: WPEProcessLauncher.launch(activity, pid, type, fd, libDir) */
    int attached = 0;
    JNIEnv* env = jni_bridge_get_env(&attached);
    if (!env) {
        LOGE("Cannot get JNIEnv for process launch");
        return -1;
    }

    jobject activity = jni_bridge_get_activity();
    jclass launcher_class = (*env)->FindClass(env, "com/vibe/os/WPEProcessLauncher");
    if (!launcher_class) {
        /* FindClass may fail from non-main threads; try via classloader */
        (*env)->ExceptionClear(env);
        /* Get classloader from activity */
        jclass act_cls = (*env)->GetObjectClass(env, activity);
        jmethodID getCL = (*env)->GetMethodID(env, act_cls, "getClassLoader",
            "()Ljava/lang/ClassLoader;");
        jobject cl = (*env)->CallObjectMethod(env, activity, getCL);
        (*env)->DeleteLocalRef(env, act_cls);
        jclass cl_cls = (*env)->FindClass(env, "java/lang/ClassLoader");
        jmethodID loadClass = (*env)->GetMethodID(env, cl_cls, "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;");
        jstring cls_name = (*env)->NewStringUTF(env, "com.vibe.os.WPEProcessLauncher");
        launcher_class = (jclass)(*env)->CallObjectMethod(env, cl, loadClass, cls_name);
        (*env)->DeleteLocalRef(env, cls_name);
        (*env)->DeleteLocalRef(env, cl_cls);
        (*env)->DeleteLocalRef(env, cl);
    }

    if (!launcher_class || (*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        LOGE("Cannot find WPEProcessLauncher class");
        jni_bridge_release_env(attached);
        return -1;
    }

    jmethodID launch_method = (*env)->GetStaticMethodID(env, launcher_class, "launch",
        "(Landroid/app/Activity;JIILjava/lang/String;)V");
    if (!launch_method || (*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        LOGE("Cannot find WPEProcessLauncher.launch method");
        (*env)->DeleteLocalRef(env, launcher_class);
        jni_bridge_release_env(attached);
        return -1;
    }

    jstring jlib_dir = (*env)->NewStringUTF(env, lib_dir);
    (*env)->CallStaticVoidMethod(env, launcher_class, launch_method,
                                 activity, (jlong)proc_id, (jint)proc_type,
                                 (jint)fd, jlib_dir);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        LOGE("WPEProcessLauncher.launch threw exception");
    }

    (*env)->DeleteLocalRef(env, jlib_dir);
    (*env)->DeleteLocalRef(env, launcher_class);
    jni_bridge_release_env(attached);

    LOGI("%s launched via Service (pid=%lld)", type_name, proc_id);
    return proc_id;
}

static void vibe_process_terminate(void* backend, int64_t pid) {
    (void)backend;
    LOGI("Terminating subprocess pid %ld", (long)pid);
    if (pid > 0) {
        kill((pid_t)pid, SIGTERM);
        waitpid((pid_t)pid, NULL, WNOHANG);
    }
}

static void register_process_provider(void) {
    static const struct wpe_process_provider_interface iface = {
        .create = NULL,
        .destroy = NULL,
        .launch = vibe_process_launch,
        .terminate = vibe_process_terminate,
        ._wpe_reserved1 = NULL,
        ._wpe_reserved2 = NULL,
        ._wpe_reserved3 = NULL,
        ._wpe_reserved4 = NULL,
        ._wpe_reserved5 = NULL,
    };
    wpe_process_provider_register_interface(&iface);
    LOGI("Process provider registered");
}

/* ---- GLib thread ---- */

static void* glib_thread_func(void* arg) {
    (void)arg;
    LOGI("GLib thread starting");
    LOGI("g_getenv(WEBKIT_INSPECTOR_SERVER)=%s", g_getenv("WEBKIT_INSPECTOR_SERVER") ?: "(null)");

    g_wpe.main_context = g_main_context_new();
    g_main_context_push_thread_default(g_wpe.main_context);

    /* Set GIO module path so GLib finds the OpenSSL TLS backend */
    {
        const char* ld = get_apk_lib_dir();
        if (ld) {
            setenv("GIO_EXTRA_MODULES", ld, 1);
            LOGI("GIO_EXTRA_MODULES=%s", ld);
        }
    }

    /* Register process provider before any WebKit calls.
     * This tells libwpe to use our fork()-based subprocess launcher
     * instead of trying to exec WPEWebProcess/WPENetworkProcess binaries. */
    register_process_provider();

    /* Init WPE loader — libwpe auto-loads libWPEBackend-default.so.
     * We bundled a copy with that name in the APK, so it loads automatically
     * when any wpe_load_object() call is made. No explicit init needed. */
    LOGI("WPE backend will auto-load as libWPEBackend-default.so");

    /* Create view backend */
    g_wpe.view_backend = WPEAndroidViewBackend_create(WEBVIEW_PX_W, WEBVIEW_PX_H);
    if (!g_wpe.view_backend) {
        LOGE("WPEAndroidViewBackend_create failed");
        goto fail;
    }

    g_wpe.wpe_backend = WPEAndroidViewBackend_getWPEViewBackend(g_wpe.view_backend);

    /* Set commit buffer handler */
    WPEAndroidViewBackend_setCommitBufferHandler(g_wpe.view_backend, NULL, on_commit_buffer);

    /* Create WebKit web view */
    WebKitWebViewBackend* webkit_backend = webkit_web_view_backend_new(
        g_wpe.wpe_backend,
        (GDestroyNotify)WPEAndroidViewBackend_destroy,
        g_wpe.view_backend);

    g_wpe.web_view = WEBKIT_WEB_VIEW(g_object_new(WEBKIT_TYPE_WEB_VIEW,
        "backend", webkit_backend,
        NULL));

    if (!g_wpe.web_view) {
        LOGE("Failed to create WebKitWebView");
        goto fail;
    }

    g_wpe.input_method_context = WEBKIT_INPUT_METHOD_CONTEXT(
        g_object_new(vibe_input_method_context_get_type(), NULL));
    webkit_web_view_set_input_method_context(g_wpe.web_view, g_wpe.input_method_context);

    /* Configure settings */
    WebKitSettings* settings = webkit_web_view_get_settings(g_wpe.web_view);
    webkit_settings_set_enable_javascript(settings, TRUE);
    webkit_settings_set_auto_load_images(settings, TRUE);
    webkit_settings_set_enable_developer_extras(settings, TRUE);

    /* Set opaque white background — prevents transparent rendering */
    {
        WebKitColor white = {1.0, 1.0, 1.0, 1.0};
        webkit_web_view_set_background_color(g_wpe.web_view, &white);
    }

    /* Connect signals */
    g_signal_connect(g_wpe.web_view, "load-changed", G_CALLBACK(on_load_changed), NULL);
    g_signal_connect(g_wpe.web_view, "notify::title", G_CALLBACK(on_title_changed), NULL);
    g_signal_connect(g_wpe.web_view, "notify::uri", G_CALLBACK(on_uri_changed), NULL);
    g_signal_connect(g_wpe.web_view, "web-process-terminated", G_CALLBACK(on_web_process_terminated), NULL);

    /* Mark view as visible and focused */
    wpe_view_backend_add_activity_state(g_wpe.wpe_backend,
        wpe_view_activity_state_visible | wpe_view_activity_state_focused | wpe_view_activity_state_in_window);

    LOGI("WPE WebKit initialized");

    /* Signal init complete */
    pthread_mutex_lock(&g_wpe.init_lock);
    g_wpe.init_done = 1;
    pthread_cond_signal(&g_wpe.init_cond);
    pthread_mutex_unlock(&g_wpe.init_lock);

    /* Run GLib main loop */
    g_wpe.main_loop = g_main_loop_new(g_wpe.main_context, FALSE);
    g_main_loop_run(g_wpe.main_loop);

    LOGI("GLib thread exiting");
    return NULL;

fail:
    LOGE("GLib thread init failed");
    pthread_mutex_lock(&g_wpe.init_lock);
    g_wpe.init_done = -1; /* error */
    pthread_cond_signal(&g_wpe.init_cond);
    pthread_mutex_unlock(&g_wpe.init_lock);
    return NULL;
}

/* ---- Dispatch helpers (invoke on GLib thread) ---- */

typedef struct {
    char* url;
} LoadUrlData;

static gboolean do_load_url(gpointer data) {
    LoadUrlData* d = (LoadUrlData*)data;
    if (g_wpe.web_view && d->url) {
        webkit_web_view_load_uri(g_wpe.web_view, d->url);
    }
    free(d->url);
    free(d);
    return G_SOURCE_REMOVE;
}

static gboolean do_go_back(gpointer data) {
    (void)data;
    if (g_wpe.web_view) webkit_web_view_go_back(g_wpe.web_view);
    return G_SOURCE_REMOVE;
}

static gboolean do_go_forward(gpointer data) {
    (void)data;
    if (g_wpe.web_view) webkit_web_view_go_forward(g_wpe.web_view);
    return G_SOURCE_REMOVE;
}

typedef struct {
    int x, y;
} TapData;

static gboolean do_tap(gpointer data) {
    TapData* d = (TapData*)data;
    if (!g_wpe.wpe_backend) { free(d); return G_SOURCE_REMOVE; }

    uint32_t t = now_ms();

    /* Touch down */
    struct wpe_input_touch_event_raw raw_down = {
        .type = wpe_input_touch_event_type_down,
        .time = t, .id = 0, .x = d->x, .y = d->y
    };
    struct wpe_input_touch_event evt_down = {
        .touchpoints = &raw_down, .touchpoints_length = 1,
        .type = wpe_input_touch_event_type_down,
        .id = 0, .time = t, .modifiers = 0
    };
    wpe_view_backend_dispatch_touch_event(g_wpe.wpe_backend, &evt_down);

    /* Touch up */
    struct wpe_input_touch_event_raw raw_up = {
        .type = wpe_input_touch_event_type_up,
        .time = t + 50, .id = 0, .x = d->x, .y = d->y
    };
    struct wpe_input_touch_event evt_up = {
        .touchpoints = &raw_up, .touchpoints_length = 1,
        .type = wpe_input_touch_event_type_up,
        .id = 0, .time = t + 50, .modifiers = 0
    };
    wpe_view_backend_dispatch_touch_event(g_wpe.wpe_backend, &evt_up);

    free(d);
    return G_SOURCE_REMOVE;
}

typedef struct {
    uint32_t keysym;
    bool pressed;
    uint32_t modifiers;
} KeyData;

static gboolean do_key(gpointer data) {
    KeyData* d = (KeyData*)data;
    if (!g_wpe.wpe_backend) { free(d); return G_SOURCE_REMOVE; }

    struct wpe_input_keyboard_event evt = {
        .time = now_ms(),
        .key_code = d->keysym,
        .hardware_key_code = 0,
        .pressed = d->pressed,
        .modifiers = d->modifiers,
    };
    wpe_view_backend_dispatch_keyboard_event(g_wpe.wpe_backend, &evt);
    free(d);
    return G_SOURCE_REMOVE;
}

typedef struct {
    char* js;
} InjectJsData;

typedef struct {
    char* text;
} CommitTextData;

typedef struct {
    int offset;
    uint32_t n_chars;
} DeleteSurroundingData;

static gboolean do_inject_js(gpointer data) {
    InjectJsData* d = (InjectJsData*)data;
    if (g_wpe.web_view && d->js) {
        webkit_web_view_evaluate_javascript(g_wpe.web_view, d->js, -1,
                                             NULL, NULL, NULL, NULL, NULL);
    }
    free(d->js);
    free(d);
    return G_SOURCE_REMOVE;
}

static gboolean do_commit_text(gpointer data) {
    CommitTextData* d = (CommitTextData*)data;
    if (g_wpe.input_method_context && d->text && d->text[0]) {
        g_signal_emit_by_name(g_wpe.input_method_context, "committed", d->text);
    }
    free(d->text);
    free(d);
    return G_SOURCE_REMOVE;
}

static gboolean do_delete_surrounding(gpointer data) {
    DeleteSurroundingData* d = (DeleteSurroundingData*)data;
    if (g_wpe.input_method_context) {
        g_signal_emit_by_name(g_wpe.input_method_context, "delete-surrounding", d->offset, d->n_chars);
    }
    free(d);
    return G_SOURCE_REMOVE;
}

typedef struct {
    int page;
} ScrollData;

static gboolean do_scroll_to_page(gpointer data) {
    ScrollData* d = (ScrollData*)data;
    if (g_wpe.web_view) {
        char js[256];
        int offset = d->page * g_wpe.view_height;
        snprintf(js, sizeof(js), "window.scrollTo(0, %d)", offset);
        webkit_web_view_evaluate_javascript(g_wpe.web_view, js, -1,
                                             NULL, NULL, NULL, NULL, NULL);
        g_wpe.current_page = d->page;
    }
    free(d);
    return G_SOURCE_REMOVE;
}

static void invoke_on_glib_thread(GSourceFunc func, gpointer data) {
    if (!g_wpe.main_context) return;
    GSource* source = g_idle_source_new();
    g_source_set_callback(source, func, data, NULL);
    g_source_attach(source, g_wpe.main_context);
    g_source_unref(source);
}

/* ---- Public API (same as webview.h) ---- */

void webview_init(struct android_app* app) {
    (void)app;
    if (g_wpe.inited) return;

    memset(&g_wpe, 0, sizeof(g_wpe));
    g_wpe.pixels = (uint32_t*)calloc(WEBVIEW_PX_W * WEBVIEW_PX_H, sizeof(uint32_t));
    g_wpe.view_height = WEBVIEW_PX_H;
    pthread_mutex_init(&g_wpe.pixel_lock, NULL);
    pthread_mutex_init(&g_wpe.init_lock, NULL);
    pthread_cond_init(&g_wpe.init_cond, NULL);

    /* Enable remote Web Inspector before WebKit loads */
    setenv("WEBKIT_INSPECTOR_SERVER", "127.0.0.1:9222", 1);
    setenv("WEBKIT_INSPECTOR_RESOURCES_PATH", VIBE_ROOT "/inspector", 1);
    LOGI("WEBKIT_INSPECTOR_SERVER=%s", getenv("WEBKIT_INSPECTOR_SERVER"));

    /* Spawn GLib thread */
    pthread_create(&g_wpe.glib_thread, NULL, glib_thread_func, NULL);

    /* Wait for init to complete */
    pthread_mutex_lock(&g_wpe.init_lock);
    while (!g_wpe.init_done) {
        pthread_cond_wait(&g_wpe.init_cond, &g_wpe.init_lock);
    }
    int result = g_wpe.init_done;
    pthread_mutex_unlock(&g_wpe.init_lock);

    if (result > 0) {
        g_wpe.inited = 1;
        LOGI("WebView (WPE) initialized");
    } else {
        LOGE("WebView (WPE) initialization failed");
    }
}

void webview_destroy(void) {
    if (!g_wpe.inited) return;

    if (g_wpe.main_loop) {
        g_main_loop_quit(g_wpe.main_loop);
    }
    pthread_join(g_wpe.glib_thread, NULL);

    if (g_wpe.main_loop) {
        g_main_loop_unref(g_wpe.main_loop);
    }
    if (g_wpe.main_context) {
        g_main_context_unref(g_wpe.main_context);
    }

    pthread_mutex_destroy(&g_wpe.pixel_lock);
    pthread_mutex_destroy(&g_wpe.init_lock);
    pthread_cond_destroy(&g_wpe.init_cond);

    free(g_wpe.pixels);
    memset(&g_wpe, 0, sizeof(g_wpe));
    LOGI("WebView (WPE) destroyed");
}

void webview_set_app(struct android_app* app) { (void)app; }
void webview_ensure_started(void) { /* WPE starts in webview_init */ }

void webview_set_view_height(int h) {
    if (h > 0) g_wpe.view_height = h;
}

void webview_load(const char* url) {
    if (!url || !g_wpe.inited) return;
    LoadUrlData* d = (LoadUrlData*)malloc(sizeof(LoadUrlData));
    d->url = strdup(url);
    invoke_on_glib_thread(do_load_url, d);
}

int webview_is_ready(void) { return g_wpe.is_ready; }
int webview_is_loading(void) { return g_wpe.is_loading; }

void webview_scroll_to_page(int page) {
    if (!g_wpe.inited) return;
    ScrollData* d = (ScrollData*)malloc(sizeof(ScrollData));
    d->page = page;
    invoke_on_glib_thread(do_scroll_to_page, d);
}

int webview_capture(void) { return 0; /* WPE renders continuously */ }

int webview_get_page(void) { return g_wpe.current_page; }

int webview_get_total_pages(void) {
    if (g_wpe.view_height <= 0) return 1;
    if (g_wpe.content_height <= 0) return 1;
    return (g_wpe.content_height + g_wpe.view_height - 1) / g_wpe.view_height;
}

int webview_get_content_height(void) { return g_wpe.content_height; }

const char* webview_get_title(void) { return g_wpe.title; }
const char* webview_get_url(void) { return g_wpe.url; }

void webview_go_back(void) {
    if (!g_wpe.inited) return;
    invoke_on_glib_thread(do_go_back, NULL);
}

void webview_go_forward(void) {
    if (!g_wpe.inited) return;
    invoke_on_glib_thread(do_go_forward, NULL);
}

void webview_send_key(uint32_t keysym, int pressed, uint32_t modifiers) {
    if (!g_wpe.inited) return;
    KeyData* d = (KeyData*)malloc(sizeof(KeyData));
    d->keysym = keysym;
    d->pressed = pressed;
    d->modifiers = modifiers;
    invoke_on_glib_thread(do_key, d);
}

void webview_commit_text(const char* text) {
    if (!text || !text[0] || !g_wpe.inited) return;
    CommitTextData* d = (CommitTextData*)malloc(sizeof(CommitTextData));
    d->text = strdup(text);
    invoke_on_glib_thread(do_commit_text, d);
}

void webview_delete_surrounding(int offset, uint32_t n_chars) {
    if (!g_wpe.inited) return;
    DeleteSurroundingData* d = (DeleteSurroundingData*)malloc(sizeof(DeleteSurroundingData));
    d->offset = offset;
    d->n_chars = n_chars;
    invoke_on_glib_thread(do_delete_surrounding, d);
}

void webview_inject_js(const char* js) {
    if (!js || !g_wpe.inited) return;
    InjectJsData* d = (InjectJsData*)malloc(sizeof(InjectJsData));
    d->js = strdup(js);
    invoke_on_glib_thread(do_inject_js, d);
}

void webview_tap(int x, int y) {
    if (!g_wpe.inited) return;
    TapData* d = (TapData*)malloc(sizeof(TapData));
    d->x = x;
    d->y = y;
    invoke_on_glib_thread(do_tap, d);
}

int webview_pump(void) {
    if (!g_wpe.inited || !g_wpe.pixels) return 0;
    /* No lock needed for dirty check — just an atomic read */
    return g_wpe.pixels_dirty;
}

const uint32_t* webview_get_pixels(void) { return g_wpe.pixels; }
int webview_pixels_dirty(void) { return g_wpe.pixels_dirty; }

void webview_pixels_clear_dirty(void) {
    pthread_mutex_lock(&g_wpe.pixel_lock);
    g_wpe.pixels_dirty = 0;
    pthread_mutex_unlock(&g_wpe.pixel_lock);
}

WebViewState* webview_get_state(void) { return NULL; }
void webview_set_state(WebViewState* state) { (void)state; }
