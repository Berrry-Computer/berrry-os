#include <EGL/egl.h>
#include <android/log.h>
#include <dlfcn.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>

#define TAG "VibeEGLTrace"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

static pthread_mutex_t g_log_lock = PTHREAD_MUTEX_INITIALIZER;
static int g_create_count = 0;
static int g_choose_count = 0;
static int g_make_current_count = 0;
static int g_bind_api_count = 0;
static int g_get_proc_count = 0;

EGLBoolean eglChooseConfig(EGLDisplay dpy, const EGLint* attrib_list,
                           EGLConfig* configs, EGLint config_size,
                           EGLint* num_config);
EGLBoolean eglBindAPI(EGLenum api);
EGLContext eglCreateContext(EGLDisplay dpy, EGLConfig config,
                            EGLContext share_context,
                            const EGLint* attrib_list);
EGLBoolean eglMakeCurrent(EGLDisplay dpy, EGLSurface draw,
                          EGLSurface read, EGLContext ctx);

static const char* egl_attr_name(EGLint attr) {
    switch (attr) {
        case EGL_NONE: return "EGL_NONE";
        case EGL_CONTEXT_CLIENT_VERSION: return "EGL_CONTEXT_CLIENT_VERSION";
        case 0x30FC: return "EGL_CONTEXT_FLAGS_KHR";
        case 0x30FD: return "EGL_CONTEXT_OPENGL_PROFILE_MASK_KHR";
        case 0x31B0: return "EGL_CONTEXT_MAJOR_VERSION_KHR";
        case 0x30FB: return "EGL_CONTEXT_OPENGL_DEBUG";
        case 0x31B1: return "EGL_CONTEXT_MINOR_VERSION_KHR";
        case EGL_RENDERABLE_TYPE: return "EGL_RENDERABLE_TYPE";
        case EGL_SURFACE_TYPE: return "EGL_SURFACE_TYPE";
        case EGL_RED_SIZE: return "EGL_RED_SIZE";
        case EGL_GREEN_SIZE: return "EGL_GREEN_SIZE";
        case EGL_BLUE_SIZE: return "EGL_BLUE_SIZE";
        case EGL_ALPHA_SIZE: return "EGL_ALPHA_SIZE";
        case EGL_DEPTH_SIZE: return "EGL_DEPTH_SIZE";
        case EGL_STENCIL_SIZE: return "EGL_STENCIL_SIZE";
        default: return NULL;
    }
}

static void format_attribs(const EGLint* attrs, char* out, size_t out_sz) {
    size_t used = 0;
    if (!out_sz) return;
    out[0] = '\0';
    if (!attrs) {
        snprintf(out, out_sz, "(null)");
        return;
    }
    for (int i = 0; attrs[i] != EGL_NONE && used + 1 < out_sz; i += 2) {
        EGLint key = attrs[i];
        EGLint val = attrs[i + 1];
        const char* name = egl_attr_name(key);
        int n = snprintf(out + used, out_sz - used, "%s%s=0x%x",
                         used ? ", " : "", name ? name : "UNKNOWN", val);
        if (n < 0 || (size_t)n >= out_sz - used) {
            used = out_sz - 1;
            break;
        }
        used += (size_t)n;
    }
    if (used + 11 < out_sz) {
        snprintf(out + used, out_sz - used, "%sEGL_NONE", used ? ", " : "");
    }
}

static void* load_sym(const char* name) {
    void* sym = dlsym(RTLD_NEXT, name);
    if (!sym) {
        LOGE("dlsym(%s) failed: %s", name, dlerror());
    }
    return sym;
}

__eglMustCastToProperFunctionPointerType eglGetProcAddress(const char* procname) {
    typedef __eglMustCastToProperFunctionPointerType (*Fn)(const char*);
    static Fn real_fn;
    if (!real_fn) real_fn = (Fn)load_sym("eglGetProcAddress");
    if (!real_fn) return 0;

    if (procname) {
        if (!strcmp(procname, "eglCreateContext")) {
            LOGI("eglGetProcAddress(%s) -> wrapper", procname);
            return (__eglMustCastToProperFunctionPointerType)eglCreateContext;
        }
        if (!strcmp(procname, "eglChooseConfig")) {
            LOGI("eglGetProcAddress(%s) -> wrapper", procname);
            return (__eglMustCastToProperFunctionPointerType)eglChooseConfig;
        }
        if (!strcmp(procname, "eglBindAPI")) {
            LOGI("eglGetProcAddress(%s) -> wrapper", procname);
            return (__eglMustCastToProperFunctionPointerType)eglBindAPI;
        }
        if (!strcmp(procname, "eglMakeCurrent")) {
            LOGI("eglGetProcAddress(%s) -> wrapper", procname);
            return (__eglMustCastToProperFunctionPointerType)eglMakeCurrent;
        }
    }

    __eglMustCastToProperFunctionPointerType fn = real_fn(procname);
    pthread_mutex_lock(&g_log_lock);
    if (procname && (!strncmp(procname, "egl", 3) || !strncmp(procname, "gl", 2)) && g_get_proc_count < 100) {
        LOGI("eglGetProcAddress(%s) -> %p", procname, fn);
        g_get_proc_count++;
    }
    pthread_mutex_unlock(&g_log_lock);
    return fn;
}

EGLBoolean eglChooseConfig(EGLDisplay dpy, const EGLint* attrib_list,
                           EGLConfig* configs, EGLint config_size,
                           EGLint* num_config) {
    typedef EGLBoolean (*Fn)(EGLDisplay, const EGLint*, EGLConfig*, EGLint, EGLint*);
    static Fn real_fn;
    if (!real_fn) real_fn = (Fn)load_sym("eglChooseConfig");
    if (!real_fn) return EGL_FALSE;

    char attrs[512];
    format_attribs(attrib_list, attrs, sizeof(attrs));
    EGLBoolean ok = real_fn(dpy, attrib_list, configs, config_size, num_config);
    EGLint err = eglGetError();

    pthread_mutex_lock(&g_log_lock);
    if (g_choose_count < 20) {
        LOGI("eglChooseConfig attrs=[%s] -> ok=%d num=%d err=0x%x",
             attrs, ok, num_config ? *num_config : -1, err);
    }
    g_choose_count++;
    pthread_mutex_unlock(&g_log_lock);
    return ok;
}

EGLBoolean eglBindAPI(EGLenum api) {
    typedef EGLBoolean (*Fn)(EGLenum);
    static Fn real_fn;
    if (!real_fn) real_fn = (Fn)load_sym("eglBindAPI");
    if (!real_fn) return EGL_FALSE;

    EGLBoolean ok = real_fn(api);
    EGLint err = eglGetError();

    pthread_mutex_lock(&g_log_lock);
    if (g_bind_api_count < 10) {
        LOGI("eglBindAPI api=0x%x -> ok=%d err=0x%x", api, ok, err);
    }
    g_bind_api_count++;
    pthread_mutex_unlock(&g_log_lock);
    return ok;
}

EGLContext eglCreateContext(EGLDisplay dpy, EGLConfig config,
                            EGLContext share_context,
                            const EGLint* attrib_list) {
    typedef EGLContext (*Fn)(EGLDisplay, EGLConfig, EGLContext, const EGLint*);
    static Fn real_fn;
    if (!real_fn) real_fn = (Fn)load_sym("eglCreateContext");
    if (!real_fn) return EGL_NO_CONTEXT;

    char attrs[512];
    format_attribs(attrib_list, attrs, sizeof(attrs));
    EGLContext ctx = real_fn(dpy, config, share_context, attrib_list);
    EGLint err = eglGetError();

    pthread_mutex_lock(&g_log_lock);
    LOGI("eglCreateContext #%d attrs=[%s] share=%p -> ctx=%p err=0x%x",
         g_create_count, attrs, share_context, ctx, err);
    g_create_count++;
    pthread_mutex_unlock(&g_log_lock);
    return ctx;
}

EGLBoolean eglMakeCurrent(EGLDisplay dpy, EGLSurface draw,
                          EGLSurface read, EGLContext ctx) {
    typedef EGLBoolean (*Fn)(EGLDisplay, EGLSurface, EGLSurface, EGLContext);
    static Fn real_fn;
    if (!real_fn) real_fn = (Fn)load_sym("eglMakeCurrent");
    if (!real_fn) return EGL_FALSE;

    EGLBoolean ok = real_fn(dpy, draw, read, ctx);
    EGLint err = eglGetError();

    pthread_mutex_lock(&g_log_lock);
    if (g_make_current_count < 20 || !ok || err != EGL_SUCCESS) {
        LOGI("eglMakeCurrent #%d ctx=%p draw=%p read=%p -> ok=%d err=0x%x",
             g_make_current_count, ctx, draw, read, ok, err);
    }
    g_make_current_count++;
    pthread_mutex_unlock(&g_log_lock);
    return ok;
}
