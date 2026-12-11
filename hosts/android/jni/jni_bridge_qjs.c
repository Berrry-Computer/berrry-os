/*
 * jni_bridge_qjs.c — Universal async JS-to-JNI bridge (QuickJS port)
 *
 * Ported from the removed JavaScriptCore jni_bridge.c with the same
 * JS-visible env.jni.* surface. JS
 * callbacks are kept as JS_DupValue'd JSValues in malloc'd JsCb boxes;
 * jni_bridge_forget_js() releases them before the host frees a context.
 *
 * All JNI calls run on worker threads. Results are delivered via JS callbacks
 * on the main thread through jni_bridge_pump() (same pattern as net.c/env.http).
 *
 * JS API — all calls take a callback as last arg:
 *   env.jni.findClass("android/os/VibrationEffect", cb)
 *   env.jni.newObject(classHandle, "()V", [], cb)
 *   env.jni.call(objHandle, "methodName", "(I)V", [42], cb)
 *   env.jni.callStatic("android/os/VibrationEffect", "createOneShot",
 *                       "(JI)Landroid/os/VibrationEffect;", [100, -1], cb)
 *   env.jni.getField(objHandle, "fieldName", "I", cb)
 *   env.jni.getStaticField("java/lang/Integer", "MAX_VALUE", "I", cb)
 *   env.jni.release(handle)          — sync, no JNI call
 *   env.jni.getActivity()            — sync, returns cached handle
 *
 * Callbacks receive (error, result) — error is null on success.
 */

#include "jni_bridge_qjs.h"
#include <math.h>
#include <stdio.h>
#include <android/log.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>

/* host_android.c: end the JS thread's idle sleep (host_android.h). */
void android_wake_js(void);

#define TAG "VibeJNI"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

/* ---- Handle table ---- */

typedef enum {
    HANDLE_NONE = 0,
    HANDLE_OBJECT,
    HANDLE_CLASS
} HandleType;

typedef struct {
    jobject ref;
    HandleType type;
    int proxy_id;       /* -1 unless this handle is a JS-implemented Proxy */
    char origin[40];    /* provenance (class/method) for leak reports */
} Handle;

static JavaVM* g_vm = NULL;
static jobject g_activity = NULL;      /* global ref */
/* Keep the raw NDK activity handle as a defensive keyboard fallback when a
 * build uses stock NativeActivity or its Java soft-input bridge is absent. */
static ANativeActivity* g_native_activity = NULL;
static struct android_app* g_app = NULL;  /* for AConfiguration queries */
static jobject g_classloader = NULL;   /* global ref — Activity's ClassLoader */
static jmethodID g_loadClass = NULL;   /* ClassLoader.loadClass(String) */
static Handle g_handles[JNI_BRIDGE_MAX_HANDLES];

/* JS context for marshaling results / proxy invocations to JS. Set in
 * jni_bridge_register, cleared in jni_bridge_forget_js / _destroy. */
static JSContext* g_ctx = NULL;

/* A JS callback held across threads: one owned (JS_DupValue'd) reference to
 * a function in g_ctx. Worker threads only carry the pointer; the JSValue is
 * created, called and freed on the JS thread. NULL pointer = no callback. */
typedef struct JsCb JsCb;   /* defined below, after MAX_ARGS */

/* ---- JS-GC-driven handle reclamation ----
 *
 * Transient JNI object handles (results of call/callStatic/newObject/findClass)
 * are handed to JS wrapped in a JniHandle object instead of a bare int. Its
 * prototype's valueOf returns the int, so every existing `h < 0` / numeric
 * read still works transparently. When JS drops the wrapper, the QuickJS
 * finalizer runs, which must not touch JNI there, so it just parks the
 * slot index on a lock-guarded ring; jni_bridge_pump() drains it on the JS
 * thread with a real JNIEnv. Net: a forgotten env.jni.release() no longer leaks
 * the 256-slot table — release() stays as an eager fast-path. Long-lived
 * handles JS caches by value (getService, getActivity) are delivered pinned as
 * plain ints and never wrapped, so nothing GC-collects them out from under a
 * cached number. */
static JSClassID g_handle_class_id = 0;   /* allocated once per process */

#define MAX_GC_FREE 512
static int g_gc_free[MAX_GC_FREE];
static int g_gc_free_count = 0;
static pthread_mutex_t g_gc_mutex = PTHREAD_MUTEX_INITIALIZER;

/* ---- Proxy support (JS-implemented Java interfaces) ----
 *
 * createProxy registers a JS callback under an integer id and returns a
 * Java handle to either java.lang.reflect.Proxy (for interfaces) or a thin
 * shim subclass (for abstract callbacks listed in g_shims below).
 *
 * Java-side InvocationHandler / shim calls JsProxyHandler.nativeOnProxyInvoke
 * on its own thread; we unbox/snapshot args and enqueue. The JS thread
 * drains the queue in jni_bridge_pump and calls the JS fn there.
 */

#define MAX_PROXIES 64
#define MAX_PROXY_INVOCATIONS 256

/* MAX_ARGS is defined further down with the signature parser; we forward-
 * declare it here so ProxyArg arrays size correctly. Keep in sync. */
#define MAX_ARGS 32

/* keep[]: JniHandle wrappers the call was given (target + args), held until
 * the result is delivered. QuickJS frees an unreferenced wrapper the moment
 * the calling closure returns (JSC's GC got to it much later), and its
 * finalizer would then hand the slot to the next pump for freeing while the
 * worker may still be using it. Proxy boxes never use keep[]. */
struct JsCb {
    JSValue fn;
    int nkeep;
    JSValue keep[MAX_ARGS + 1];
};

static JsCb* g_proxy_cb[MAX_PROXIES]; /* boxed + JS_DupValue'd, NULL = free */
/* Bumped each time a slot is taken. The Java handler carries
 * (gen << 32 | pid), and the drain drops an invocation whose gen is not the
 * slot's current one: a freed proxy that Java still holds (a released-late
 * MediaPlayer's OnPreparedListener) must not run the slot's next owner. */
static uint32_t g_proxy_gen[MAX_PROXIES];

typedef struct {
    int kind;   /* 0=null, 1=int, 2=long, 3=double, 4=bool, 5=string, 6=object */
    union {
        jint i;
        jlong j;
        jdouble d;
        jboolean z;
        char* s;
        jobject obj;  /* global ref; transferred to handle table during drain */
    };
} ProxyArg;

typedef struct {
    int proxy_id;
    uint32_t proxy_gen;
    char* method;
    ProxyArg args[MAX_ARGS];
    int arg_count;
} ProxyInvocation;

/* Ring buffer; guarded by g_mutex (declared further down). */
static ProxyInvocation g_proxy_q[MAX_PROXY_INVOCATIONS];
static int g_proxy_q_head = 0, g_proxy_q_tail = 0, g_proxy_q_count = 0;

/* Abstract callbacks Proxy.newProxyInstance can't implement. Native maps the
 * iface name (slash form) → shim class; shim ctor takes a JsProxyHandler. */
static const struct { const char* iface; const char* shim; } g_shims[] = {
    {"android/hardware/camera2/CameraDevice$StateCallback",
     "com/vibe/os/JsCameraStateCallback"},
    {"android/hardware/camera2/CameraCaptureSession$StateCallback",
     "com/vibe/os/JsCameraSessionStateCallback"},
    {"android/hardware/camera2/CameraCaptureSession$CaptureCallback",
     "com/vibe/os/JsCameraCaptureCallback"},
    {"android/bluetooth/BluetoothGattCallback",
     "com/vibe/os/JsBluetoothGattCallback"},
    {"android/database/ContentObserver",
     "com/vibe/os/JsContentObserver"},
};
static const int g_shim_count = (int)(sizeof(g_shims) / sizeof(g_shims[0]));

/* ---- Async result queue ---- */

#define MAX_PENDING 32

/* Result types for the pending queue */
typedef enum {
    RESULT_HANDLE,   /* int handle */
    RESULT_INT,
    RESULT_DOUBLE,
    RESULT_BOOL,
    RESULT_STRING,   /* char* (freed after delivery) */
    RESULT_VOID,
    RESULT_ERROR,    /* char* error message */
    RESULT_ROWS      /* 2D string array — for content.query */
} ResultType;

typedef struct {
    ResultType type;
    union {
        int handle;
        int ival;
        double dval;
        int bval;
        char* sval;     /* malloc'd */
        struct {
            char*** rows;   /* rows[r][c]; each cell malloc'd or NULL */
            int row_count;
            int col_count;
        } rows;
    } value;
    char* error;        /* malloc'd or NULL */
    JsCb* callback;        /* boxed JS fn, see JsCb */
    int pin;            /* 1 = deliver handle as a plain int, not a GC wrapper
                         * (long-lived handles JS caches by value, e.g. a system
                         * service); 0 = wrap so JS GC reclaims the slot. */
} PendingResult;

static pthread_mutex_t g_mutex = PTHREAD_MUTEX_INITIALIZER;
/* Growable async-result queue. Fixed-size queues silently dropped callbacks
 * on overflow (a burst of async jni.call()s — e.g. camera open — could exceed
 * the cap), which hung the JS continuation forever. The buffer grows instead.
 * MAX_PENDING is the initial capacity; it doubles as needed. */
static PendingResult* g_pending = NULL;
static int g_pending_count = 0;
static int g_pending_cap = 0;

static void free_rows(char*** rows, int row_count, int col_count) {
    if (!rows) return;
    for (int i = 0; i < row_count; i++) {
        if (!rows[i]) continue;
        for (int c = 0; c < col_count; c++) free(rows[i][c]);
        free(rows[i]);
    }
    free(rows);
}

static void push_result(PendingResult r) {
    pthread_mutex_lock(&g_mutex);
    if (g_pending_count >= g_pending_cap) {
        int ncap = g_pending_cap ? g_pending_cap * 2 : MAX_PENDING;
        PendingResult* np = realloc(g_pending, ncap * sizeof(PendingResult));
        if (!np) {
            pthread_mutex_unlock(&g_mutex);
            LOGE("JNI result queue OOM (cap %d), dropping", g_pending_cap);
            free(r.error);
            if (r.type == RESULT_STRING) free(r.value.sval);
            if (r.type == RESULT_ROWS) {
                free_rows(r.value.rows.rows, r.value.rows.row_count,
                          r.value.rows.col_count);
            }
            return;
        }
        g_pending = np;
        g_pending_cap = ncap;
    }
    g_pending[g_pending_count++] = r;
    pthread_mutex_unlock(&g_mutex);
    android_wake_js();
}

/* ---- Handle operations (thread-safe via global refs) ---- */

static int handle_alloc_global(jobject global_ref, HandleType type) {
    /* Caller must pass a global ref (already created). No JNIEnv needed.
     * On -1 the caller reports "JNI handle table full" as the error: -1 as a
     * result is a Java null, so passing it on turned a full table into
     * "Invalid class handle" one call later. */
    if (!global_ref) return -1;
    for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) {
        if (g_handles[i].type == HANDLE_NONE) {
            g_handles[i].ref = global_ref;
            g_handles[i].type = type;
            g_handles[i].proxy_id = -1;
            return i;
        }
    }
    /* Table exhausted. Dump a histogram of slot origins (rate-limited) so a
     * PINNED or live-referenced leak — which the GC-drain canary never sees —
     * can be named. Aggregate by origin string; O(n^2) over 256 slots is fine
     * at this failure rate. */
    static int full_count = 0;
    if ((full_count++ % 128) == 0) {
        LOGE("Handle table full! origin histogram:");
        char seen[JNI_BRIDGE_MAX_HANDLES] = {0};
        for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) {
            if (g_handles[i].type == HANDLE_NONE || seen[i]) continue;
            const char* oi = g_handles[i].origin[0] ? g_handles[i].origin : "?";
            int n = 0;
            for (int j = i; j < JNI_BRIDGE_MAX_HANDLES; j++) {
                if (g_handles[j].type == HANDLE_NONE) continue;
                const char* oj = g_handles[j].origin[0] ? g_handles[j].origin : "?";
                if (strcmp(oi, oj) == 0) { seen[j] = 1; n++; }
            }
            LOGE("  %4d x %s", n, oi);
        }
    } else {
        LOGE("Handle table full!");
    }
    return -1;
}

static jobject handle_get(int h) {
    if (h < 1 || h >= JNI_BRIDGE_MAX_HANDLES) return NULL;
    return g_handles[h].ref;
}

/* Unused (as it was in the removed JSC jni_bridge.c); kept for parity, marked so -Wall is clean. */
__attribute__((unused))
static HandleType handle_type_get(int h) {
    if (h < 1 || h >= JNI_BRIDGE_MAX_HANDLES) return HANDLE_NONE;
    return g_handles[h].type;
}

static void handle_free(JNIEnv* env, int h) {
    if (h < 1 || h >= JNI_BRIDGE_MAX_HANDLES) return;
    /* If this handle backs a JS proxy, release the JS callback slot too.
     * Otherwise the proxy table leaks one slot per createProxy/release pair. */
    int pid = g_handles[h].proxy_id;
    if (pid >= 0 && pid < MAX_PROXIES) {
        if (g_proxy_cb[pid]) {
            if (g_ctx) JS_FreeValue(g_ctx, g_proxy_cb[pid]->fn);
            free(g_proxy_cb[pid]);
        }
        g_proxy_cb[pid] = NULL;
    }
    if (g_handles[h].ref) {
        (*env)->DeleteGlobalRef(env, g_handles[h].ref);
    }
    g_handles[h].ref = NULL;
    g_handles[h].type = HANDLE_NONE;
    g_handles[h].proxy_id = -1;
    g_handles[h].origin[0] = '\0';
}

/* Record who allocated a slot (target class + method) so a later leak report
 * can name the culprit. Either arg may be NULL. */
static void handle_set_origin(int h, const char* cls, const char* method) {
    if (h < 1 || h >= JNI_BRIDGE_MAX_HANDLES) return;
    if (cls && method)
        snprintf(g_handles[h].origin, sizeof g_handles[h].origin, "%s.%s", cls, method);
    else if (cls)
        snprintf(g_handles[h].origin, sizeof g_handles[h].origin, "%s", cls);
    else if (method)
        snprintf(g_handles[h].origin, sizeof g_handles[h].origin, "%s", method);
}

/* Finalizer -- under QuickJS it runs on the JS thread, either when the last
 * reference to the wrapper drops or during a cycle GC (possibly from inside
 * JS_FreeContext / JS_FreeRuntime). It still must NOT call into JNI there, so
 * it only parks the slot index; jni_bridge_pump drains it with a real JNIEnv. */
static void handle_js_finalize(JSRuntime* rt, JSValue obj) {
    (void)rt;
    intptr_t h = (intptr_t)JS_GetOpaque(obj, g_handle_class_id);
    if (h <= 0) return;                    /* disarmed by an eager release() */
    pthread_mutex_lock(&g_gc_mutex);
    if (g_gc_free_count < MAX_GC_FREE) g_gc_free[g_gc_free_count++] = (int)h;
    pthread_mutex_unlock(&g_gc_mutex);
}

/* 1 if v is a JniHandle wrapper object (armed or disarmed). */
static int handle_is_wrapper(JSValueConst v) {
    return g_handle_class_id != 0 && JS_GetClassID(v) == g_handle_class_id;
}

/* Slot number a wrapper carries; 0 once pin()/release() disarmed it. */
static int handle_wrapper_slot(JSValueConst v) {
    return (int)(intptr_t)JS_GetOpaque(v, g_handle_class_id);
}

/* JniHandle.prototype.valueOf / toString. Under JSC the class's
 * convertToType returned the slot int for numeric coercion; QuickJS reaches
 * the same int through valueOf, so `h < 0`, `+h`, `h|0`, `h == 5` and
 * `h + ""` keep working. toString gives the decimal slot. */
static JSValue handle_js_valueOf(JSContext* ctx, JSValueConst this_val,
                                 int argc, JSValueConst* argv) {
    (void)argc; (void)argv;
    if (!handle_is_wrapper(this_val))
        return JS_ThrowTypeError(ctx, "not a JniHandle");
    return JS_NewInt32(ctx, handle_wrapper_slot(this_val));
}

static JSValue handle_js_toString(JSContext* ctx, JSValueConst this_val,
                                  int argc, JSValueConst* argv) {
    (void)argc; (void)argv;
    if (!handle_is_wrapper(this_val))
        return JS_ThrowTypeError(ctx, "not a JniHandle");
    char buf[16];
    snprintf(buf, sizeof buf, "%d", handle_wrapper_slot(this_val));
    return JS_NewString(ctx, buf);
}

/* Wrap a freshly allocated slot so JS GC can reclaim it. Error sentinels
 * (h < 1) and the pre-class-init window stay bare numbers. */
static JSValue handle_to_js(JSContext* ctx, int h) {
    if (h < 1 || !g_handle_class_id) return JS_NewInt32(ctx, h);
    JSValue o = JS_NewObjectClass(ctx, (int)g_handle_class_id);
    if (JS_IsException(o)) {
        /* OOM: hand back the bare number (slot then needs an explicit
         * release(), exactly like a pinned handle). */
        JS_FreeValue(ctx, JS_GetException(ctx));
        return JS_NewInt32(ctx, h);
    }
    JS_SetOpaque(o, (void*)(intptr_t)h);
    return o;
}

/* Drain finalizer-parked slots on the JS thread (called from jni_bridge_pump).
 * A slot only reaches the park ring if JS dropped its wrapper WITHOUT calling
 * release() (release disarms the finalizer), so every one is a genuine leak —
 * log its origin so the offending call site can be fixed at the source. */
static void handle_gc_drain(JNIEnv* env) {
    for (;;) {
        int h = 0;
        pthread_mutex_lock(&g_gc_mutex);
        if (g_gc_free_count > 0) h = g_gc_free[--g_gc_free_count];
        pthread_mutex_unlock(&g_gc_mutex);
        if (!h) break;
        const char* o = (h >= 1 && h < JNI_BRIDGE_MAX_HANDLES
                         && g_handles[h].origin[0]) ? g_handles[h].origin : "?";
        LOGI("gc reclaimed leaked handle #%d from %s (missing release())", h, o);
        handle_free(env, h);
    }
}

/* ---- FindClass via app ClassLoader (works from any thread) ---- */

static jclass find_app_class(JNIEnv* env, const char* name) {
    /* Convert "com/vibe/os/Foo" to "com.vibe.os.Foo" for loadClass() */
    if (g_classloader && g_loadClass) {
        char dotname[256];
        int len = strlen(name);
        if (len >= 256) len = 255;
        for (int i = 0; i < len; i++)
            dotname[i] = (name[i] == '/') ? '.' : name[i];
        dotname[len] = '\0';

        jstring jname = (*env)->NewStringUTF(env, dotname);
        jclass cls = (jclass)(*env)->CallObjectMethod(env, g_classloader, g_loadClass, jname);
        (*env)->DeleteLocalRef(env, jname);
        if ((*env)->ExceptionCheck(env)) {
            (*env)->ExceptionClear(env);
            /* Fall through to FindClass */
        } else if (cls) {
            return cls;
        }
    }
    /* Fallback to FindClass (works for system classes) */
    return (*env)->FindClass(env, name);
}

/* ---- Exception check (returns malloc'd error string or NULL) ---- */

static char* get_exception(JNIEnv* env) {
    if (!(*env)->ExceptionCheck(env)) return NULL;

    jthrowable ex = (*env)->ExceptionOccurred(env);
    (*env)->ExceptionClear(env);

    char* msg = NULL;
    if (ex) {
        jclass cls = (*env)->GetObjectClass(env, ex);
        jmethodID getMessage = (*env)->GetMethodID(env, cls, "getMessage",
            "()Ljava/lang/String;");
        jstring jmsg = (jstring)(*env)->CallObjectMethod(env, ex, getMessage);
        (*env)->DeleteLocalRef(env, cls);

        if (jmsg) {
            const char* chars = (*env)->GetStringUTFChars(env, jmsg, NULL);
            if (chars) {
                msg = strdup(chars);
                (*env)->ReleaseStringUTFChars(env, jmsg, chars);
            }
            (*env)->DeleteLocalRef(env, jmsg);
        }
        (*env)->DeleteLocalRef(env, ex);
    }
    return msg ? msg : strdup("JNI exception");
}

/* ---- Signature parser ---- */
/* MAX_ARGS was forward-declared above. */

typedef struct {
    char types[MAX_ARGS];            /* I,J,F,D,Z,B,C,S,L,[ */
    char class_names[MAX_ARGS][128]; /* for L-types */
    int count;
    char ret_type;
    char ret_class[128];
} ParsedSig;

static ParsedSig parse_sig(const char* sig) {
    ParsedSig p;
    memset(&p, 0, sizeof(p));
    if (!sig || sig[0] != '(') return p;
    const char* s = sig + 1;

    while (*s && *s != ')' && p.count < MAX_ARGS) {
        int i = p.count;
        switch (*s) {
            case 'Z': case 'B': case 'C': case 'S':
            case 'I': case 'J': case 'F': case 'D':
                p.types[i] = *s++;
                break;
            case 'L': {
                p.types[i] = 'L';
                s++;
                const char* semi = strchr(s, ';');
                if (semi) {
                    int len = semi - s;
                    if (len >= 128) len = 127;
                    memcpy(p.class_names[i], s, len);
                    p.class_names[i][len] = '\0';
                    s = semi + 1;
                }
                break;
            }
            case '[':
                p.types[i] = '[';
                s++;
                if (*s == 'L') {
                    const char* semi = strchr(s, ';');
                    if (semi) s = semi + 1;
                } else if (*s) s++;
                break;
            default: s++; break;
        }
        p.count++;
    }

    if (*s == ')') {
        s++;
        if (*s == 'V') {
            p.ret_type = 'V';
        } else if (*s == 'L') {
            p.ret_type = 'L';
            s++;
            const char* semi = strchr(s, ';');
            if (semi) {
                int len = semi - s;
                if (len >= 128) len = 127;
                memcpy(p.ret_class, s, len);
                p.ret_class[len] = '\0';
            }
        } else if (*s == '[') {
            p.ret_type = 'L'; /* arrays are objects */
        } else {
            p.ret_type = *s;
        }
    }
    return p;
}

/* ---- Serialized argument (safe to pass between threads) ---- */

typedef enum {
    SARG_INT, SARG_LONG, SARG_FLOAT, SARG_DOUBLE,
    SARG_BOOL, SARG_STRING, SARG_HANDLE, SARG_NULL
} SerArgType;

typedef struct {
    SerArgType type;
    union {
        jint i;
        jlong j;
        jfloat f;
        jdouble d;
        jboolean z;
        char* s;    /* malloc'd */
        int handle;
    };
} SerArg;

/* ---- Worker task ---- */

typedef enum {
    TASK_FIND_CLASS,
    TASK_NEW_OBJECT,
    TASK_CALL,
    TASK_CALL_STATIC,
    TASK_GET_FIELD,
    TASK_GET_STATIC_FIELD,
    TASK_GET_SERVICE,
} TaskType;

typedef struct {
    TaskType task;
    char* class_name;    /* malloc'd, for findClass/callStatic/getStaticField/getService */
    char* method_name;   /* malloc'd */
    char* sig;           /* malloc'd, JNI signature */
    int obj_handle;      /* for call/getField */
    SerArg args[MAX_ARGS];
    int arg_count;
    JsCb* callback;       /* boxed JS fn, see JsCb */
} WorkTask;

typedef struct WorkNode {
    WorkTask* task;
    struct WorkNode* next;
} WorkNode;

#define JNI_WORKER_COUNT 4

static pthread_mutex_t g_work_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_work_cond = PTHREAD_COND_INITIALIZER;
static pthread_t g_workers[JNI_WORKER_COUNT];
static int g_workers_started = 0;
static int g_work_stop = 0;
static WorkNode* g_work_head = NULL;
static WorkNode* g_work_tail = NULL;

static void free_task(WorkTask* t) {
    free(t->class_name);
    free(t->method_name);
    free(t->sig);
    for (int i = 0; i < t->arg_count; i++) {
        if (t->args[i].type == SARG_STRING) free(t->args[i].s);
    }
    free(t);
}

/* ---- Marshal serialized args → jvalue (on worker thread) ---- */

static void marshal_args(JNIEnv* env, SerArg* sargs, int count,
                         ParsedSig* sig, jvalue* out) {
    for (int i = 0; i < count && i < sig->count; i++) {
        switch (sargs[i].type) {
            case SARG_BOOL:   out[i].z = sargs[i].z; break;
            case SARG_INT:    out[i].i = sargs[i].i; break;
            case SARG_LONG:   out[i].j = sargs[i].j; break;
            case SARG_FLOAT:  out[i].f = sargs[i].f; break;
            case SARG_DOUBLE: out[i].d = sargs[i].d; break;
            case SARG_STRING:
                out[i].l = sargs[i].s ? (*env)->NewStringUTF(env, sargs[i].s) : NULL;
                break;
            case SARG_HANDLE:
                out[i].l = handle_get(sargs[i].handle);
                break;
            case SARG_NULL:
                out[i].l = NULL;
                break;
        }
    }
}

static void cleanup_marshal(JNIEnv* env, SerArg* sargs, int count, jvalue* jargs) {
    for (int i = 0; i < count; i++) {
        if (sargs[i].type == SARG_STRING && jargs[i].l) {
            (*env)->DeleteLocalRef(env, jargs[i].l);
        }
    }
}

/* ---- Process return value into a PendingResult (on worker thread) ---- */

static PendingResult make_result_from_return(JNIEnv* env, char ret_type,
                                              const char* ret_class,
                                              jobject obj_ret,
                                              JsCb* callback) {
    PendingResult r = {0};
    r.callback = callback;

    switch (ret_type) {
        case 'V':
            r.type = RESULT_VOID;
            return r;
        case 'Z':
            r.type = RESULT_BOOL;
            r.value.bval = (int)(intptr_t)obj_ret;
            return r;
        case 'B': case 'C': case 'S': case 'I':
            r.type = RESULT_INT;
            r.value.ival = (int)(intptr_t)obj_ret;
            return r;
        case 'J':
            r.type = RESULT_DOUBLE;
            r.value.dval = (double)(long)(intptr_t)obj_ret;
            return r;
        case 'F': {
            union { jint i; jfloat f; } u;
            u.i = (jint)(intptr_t)obj_ret;
            r.type = RESULT_DOUBLE;
            r.value.dval = u.f;
            return r;
        }
        case 'D': {
            union { jlong l; jdouble d; } u;
            u.l = (jlong)(intptr_t)obj_ret;
            r.type = RESULT_DOUBLE;
            r.value.dval = u.d;
            return r;
        }
        case 'L':
            break;
        default:
            r.type = RESULT_VOID;
            return r;
    }

    /* Object return */
    if (!obj_ret) {
        r.type = RESULT_HANDLE;
        r.value.handle = -1;
        return r;
    }

    /* Check if it's a String */
    jclass str_class = (*env)->FindClass(env, "java/lang/String");
    if ((*env)->IsInstanceOf(env, obj_ret, str_class)) {
        const char* chars = (*env)->GetStringUTFChars(env, (jstring)obj_ret, NULL);
        r.type = RESULT_STRING;
        r.value.sval = chars ? strdup(chars) : strdup("");
        if (chars) (*env)->ReleaseStringUTFChars(env, (jstring)obj_ret, chars);
        (*env)->DeleteLocalRef(env, str_class);
        (*env)->DeleteLocalRef(env, obj_ret);
        return r;
    }
    (*env)->DeleteLocalRef(env, str_class);

    /* Check boxed Integer */
    jclass int_class = (*env)->FindClass(env, "java/lang/Integer");
    if ((*env)->IsInstanceOf(env, obj_ret, int_class)) {
        jmethodID m = (*env)->GetMethodID(env, int_class, "intValue", "()I");
        r.type = RESULT_INT;
        r.value.ival = (*env)->CallIntMethod(env, obj_ret, m);
        (*env)->DeleteLocalRef(env, int_class);
        (*env)->DeleteLocalRef(env, obj_ret);
        return r;
    }
    (*env)->DeleteLocalRef(env, int_class);

    /* Check boxed Boolean */
    jclass bool_class = (*env)->FindClass(env, "java/lang/Boolean");
    if ((*env)->IsInstanceOf(env, obj_ret, bool_class)) {
        jmethodID m = (*env)->GetMethodID(env, bool_class, "booleanValue", "()Z");
        r.type = RESULT_BOOL;
        r.value.bval = (*env)->CallBooleanMethod(env, obj_ret, m);
        (*env)->DeleteLocalRef(env, bool_class);
        (*env)->DeleteLocalRef(env, obj_ret);
        return r;
    }
    (*env)->DeleteLocalRef(env, bool_class);

    /* Check boxed Long */
    jclass long_class = (*env)->FindClass(env, "java/lang/Long");
    if ((*env)->IsInstanceOf(env, obj_ret, long_class)) {
        jmethodID m = (*env)->GetMethodID(env, long_class, "longValue", "()J");
        r.type = RESULT_DOUBLE;
        r.value.dval = (double)(*env)->CallLongMethod(env, obj_ret, m);
        (*env)->DeleteLocalRef(env, long_class);
        (*env)->DeleteLocalRef(env, obj_ret);
        return r;
    }
    (*env)->DeleteLocalRef(env, long_class);

    /* Check boxed Double/Float */
    jclass dbl_class = (*env)->FindClass(env, "java/lang/Double");
    if ((*env)->IsInstanceOf(env, obj_ret, dbl_class)) {
        jmethodID m = (*env)->GetMethodID(env, dbl_class, "doubleValue", "()D");
        r.type = RESULT_DOUBLE;
        r.value.dval = (*env)->CallDoubleMethod(env, obj_ret, m);
        (*env)->DeleteLocalRef(env, dbl_class);
        (*env)->DeleteLocalRef(env, obj_ret);
        return r;
    }
    (*env)->DeleteLocalRef(env, dbl_class);

    /* Store as handle (create global ref, delete local) */
    jobject gref = (*env)->NewGlobalRef(env, obj_ret);
    (*env)->DeleteLocalRef(env, obj_ret);
    int h = handle_alloc_global(gref, HANDLE_OBJECT);
    if (h < 0 && gref) (*env)->DeleteGlobalRef(env, gref);
    r.type = RESULT_HANDLE;
    r.value.handle = h;
    if (h < 0) r.error = strdup("JNI handle table full");
    return r;
}

/* ---- Dispatch call by return type (on worker thread) ---- */

typedef jobject (*CallFn)(JNIEnv*, void* target, jmethodID, jvalue*);

static PendingResult do_instance_call(JNIEnv* env, jobject obj, jmethodID mid,
                                       jvalue* jargs, ParsedSig* sig,
                                       JsCb* callback) {
    PendingResult r = {0};
    r.callback = callback;
    char* err;

    switch (sig->ret_type) {
        case 'V':
            (*env)->CallVoidMethodA(env, obj, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_VOID;
            return r;
        case 'Z': {
            jboolean v = (*env)->CallBooleanMethodA(env, obj, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_BOOL; r.value.bval = v; return r;
        }
        case 'B': {
            jbyte v = (*env)->CallByteMethodA(env, obj, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_INT; r.value.ival = v; return r;
        }
        case 'C': {
            jchar v = (*env)->CallCharMethodA(env, obj, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_INT; r.value.ival = v; return r;
        }
        case 'S': {
            jshort v = (*env)->CallShortMethodA(env, obj, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_INT; r.value.ival = v; return r;
        }
        case 'I': {
            jint v = (*env)->CallIntMethodA(env, obj, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_INT; r.value.ival = v; return r;
        }
        case 'J': {
            jlong v = (*env)->CallLongMethodA(env, obj, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_DOUBLE; r.value.dval = (double)v; return r;
        }
        case 'F': {
            jfloat v = (*env)->CallFloatMethodA(env, obj, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_DOUBLE; r.value.dval = v; return r;
        }
        case 'D': {
            jdouble v = (*env)->CallDoubleMethodA(env, obj, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_DOUBLE; r.value.dval = v; return r;
        }
        case 'L': {
            jobject v = (*env)->CallObjectMethodA(env, obj, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            return make_result_from_return(env, 'L', sig->ret_class, v, callback);
        }
    }
    r.type = RESULT_VOID;
    return r;
}

static PendingResult do_static_call(JNIEnv* env, jclass cls, jmethodID mid,
                                     jvalue* jargs, ParsedSig* sig,
                                     JsCb* callback) {
    PendingResult r = {0};
    r.callback = callback;
    char* err;

    switch (sig->ret_type) {
        case 'V':
            (*env)->CallStaticVoidMethodA(env, cls, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_VOID; return r;
        case 'Z': {
            jboolean v = (*env)->CallStaticBooleanMethodA(env, cls, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_BOOL; r.value.bval = v; return r;
        }
        case 'B': {
            jbyte v = (*env)->CallStaticByteMethodA(env, cls, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_INT; r.value.ival = v; return r;
        }
        case 'C': {
            jchar v = (*env)->CallStaticCharMethodA(env, cls, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_INT; r.value.ival = v; return r;
        }
        case 'S': {
            jshort v = (*env)->CallStaticShortMethodA(env, cls, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_INT; r.value.ival = v; return r;
        }
        case 'I': {
            jint v = (*env)->CallStaticIntMethodA(env, cls, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_INT; r.value.ival = v; return r;
        }
        case 'J': {
            jlong v = (*env)->CallStaticLongMethodA(env, cls, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_DOUBLE; r.value.dval = (double)v; return r;
        }
        case 'F': {
            jfloat v = (*env)->CallStaticFloatMethodA(env, cls, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_DOUBLE; r.value.dval = v; return r;
        }
        case 'D': {
            jdouble v = (*env)->CallStaticDoubleMethodA(env, cls, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            r.type = RESULT_DOUBLE; r.value.dval = v; return r;
        }
        case 'L': {
            jobject v = (*env)->CallStaticObjectMethodA(env, cls, mid, jargs);
            err = get_exception(env);
            if (err) { r.type = RESULT_ERROR; r.error = err; return r; }
            return make_result_from_return(env, 'L', sig->ret_class, v, callback);
        }
    }
    r.type = RESULT_VOID;
    return r;
}

/* ---- Worker thread ---- */

static void run_work_task(WorkTask* task, JNIEnv* env) {
    PendingResult r = {0};
    r.callback = task->callback;

    switch (task->task) {
        case TASK_FIND_CLASS: {
            jclass cls = find_app_class(env, task->class_name);
            char* err = get_exception(env);
            if (err || !cls) {
                r.type = RESULT_ERROR;
                r.error = err ? err : strdup("FindClass failed");
                if (cls) (*env)->DeleteLocalRef(env, cls);
            } else {
                jobject gref = (*env)->NewGlobalRef(env, cls);
                (*env)->DeleteLocalRef(env, cls);
                int h = handle_alloc_global(gref, HANDLE_CLASS);
                if (h < 0) (*env)->DeleteGlobalRef(env, gref);
                r.type = RESULT_HANDLE;
                r.value.handle = h;
                if (h < 0) r.error = strdup("JNI handle table full");
            }
            break;
        }

        case TASK_NEW_OBJECT: {
            jclass cls = (jclass)handle_get(task->obj_handle);
            if (!cls) { r.type = RESULT_ERROR; r.error = strdup("Invalid class handle"); break; }

            ParsedSig ps = parse_sig(task->sig);
            jmethodID ctor = (*env)->GetMethodID(env, cls, "<init>", task->sig);
            char* err = get_exception(env);
            if (err || !ctor) {
                r.type = RESULT_ERROR;
                r.error = err ? err : strdup("Constructor not found");
                break;
            }

            jvalue jargs[MAX_ARGS] = {0};
            marshal_args(env, task->args, task->arg_count, &ps, jargs);

            jobject obj = (*env)->NewObjectA(env, cls, ctor, jargs);
            cleanup_marshal(env, task->args, task->arg_count, jargs);
            err = get_exception(env);
            if (err || !obj) {
                r.type = RESULT_ERROR;
                r.error = err ? err : strdup("NewObject failed");
                if (obj) (*env)->DeleteLocalRef(env, obj);
            } else {
                jobject gref = (*env)->NewGlobalRef(env, obj);
                (*env)->DeleteLocalRef(env, obj);
                int h = handle_alloc_global(gref, HANDLE_OBJECT);
                if (h < 0) (*env)->DeleteGlobalRef(env, gref);
                r.type = RESULT_HANDLE;
                r.value.handle = h;
                if (h < 0) r.error = strdup("JNI handle table full");
            }
            break;
        }

        case TASK_CALL: {
            jobject obj = handle_get(task->obj_handle);
            if (!obj) { r.type = RESULT_ERROR; r.error = strdup("Invalid object handle"); break; }

            ParsedSig ps = parse_sig(task->sig);
            jclass cls = (*env)->GetObjectClass(env, obj);
            jmethodID mid = (*env)->GetMethodID(env, cls, task->method_name, task->sig);
            (*env)->DeleteLocalRef(env, cls);
            char* err = get_exception(env);
            if (err || !mid) {
                r.type = RESULT_ERROR;
                r.error = err ? err : strdup("Method not found");
                break;
            }

            jvalue jargs[MAX_ARGS] = {0};
            marshal_args(env, task->args, task->arg_count, &ps, jargs);
            r = do_instance_call(env, obj, mid, jargs, &ps, task->callback);
            cleanup_marshal(env, task->args, task->arg_count, jargs);
            break;
        }

        case TASK_CALL_STATIC: {
            jclass cls = find_app_class(env, task->class_name);
            char* err = get_exception(env);
            if (err || !cls) {
                r.type = RESULT_ERROR;
                r.error = err ? err : strdup("FindClass failed");
                break;
            }

            ParsedSig ps = parse_sig(task->sig);
            jmethodID mid = (*env)->GetStaticMethodID(env, cls, task->method_name, task->sig);
            err = get_exception(env);
            if (err || !mid) {
                r.type = RESULT_ERROR;
                r.error = err ? err : strdup("Static method not found");
                (*env)->DeleteLocalRef(env, cls);
                break;
            }

            jvalue jargs[MAX_ARGS] = {0};
            marshal_args(env, task->args, task->arg_count, &ps, jargs);
            r = do_static_call(env, cls, mid, jargs, &ps, task->callback);
            cleanup_marshal(env, task->args, task->arg_count, jargs);
            (*env)->DeleteLocalRef(env, cls);
            break;
        }

        case TASK_GET_FIELD: {
            jobject obj = handle_get(task->obj_handle);
            if (!obj) { r.type = RESULT_ERROR; r.error = strdup("Invalid object handle"); break; }

            jclass cls = (*env)->GetObjectClass(env, obj);
            jfieldID fid = (*env)->GetFieldID(env, cls, task->method_name, task->sig);
            (*env)->DeleteLocalRef(env, cls);
            char* err = get_exception(env);
            if (err || !fid) {
                r.type = RESULT_ERROR;
                r.error = err ? err : strdup("Field not found");
                break;
            }

            switch (task->sig[0]) {
                case 'Z': r.type = RESULT_BOOL; r.value.bval = (*env)->GetBooleanField(env, obj, fid); break;
                case 'B': case 'C': case 'S': case 'I':
                    r.type = RESULT_INT; r.value.ival = (*env)->GetIntField(env, obj, fid); break;
                case 'J': r.type = RESULT_DOUBLE; r.value.dval = (double)(*env)->GetLongField(env, obj, fid); break;
                case 'F': r.type = RESULT_DOUBLE; r.value.dval = (*env)->GetFloatField(env, obj, fid); break;
                case 'D': r.type = RESULT_DOUBLE; r.value.dval = (*env)->GetDoubleField(env, obj, fid); break;
                case 'L': case '[': {
                    jobject val = (*env)->GetObjectField(env, obj, fid);
                    char ret_class[128] = {0};
                    if (task->sig[0] == 'L') {
                        const char* start = task->sig + 1;
                        const char* semi = strchr(start, ';');
                        if (semi) { int len = semi - start; if (len > 127) len = 127; memcpy(ret_class, start, len); }
                    }
                    r = make_result_from_return(env, 'L', ret_class, val, task->callback);
                    break;
                }
                default: r.type = RESULT_VOID; break;
            }
            break;
        }

        case TASK_GET_STATIC_FIELD: {
            jclass cls = find_app_class(env, task->class_name);
            char* err = get_exception(env);
            if (err || !cls) {
                r.type = RESULT_ERROR;
                r.error = err ? err : strdup("FindClass failed");
                break;
            }
            jfieldID fid = (*env)->GetStaticFieldID(env, cls, task->method_name, task->sig);
            err = get_exception(env);
            if (err || !fid) {
                r.type = RESULT_ERROR;
                r.error = err ? err : strdup("Static field not found");
                (*env)->DeleteLocalRef(env, cls);
                break;
            }

            switch (task->sig[0]) {
                case 'Z': r.type = RESULT_BOOL; r.value.bval = (*env)->GetStaticBooleanField(env, cls, fid); break;
                case 'B': case 'C': case 'S': case 'I':
                    r.type = RESULT_INT; r.value.ival = (*env)->GetStaticIntField(env, cls, fid); break;
                case 'J': r.type = RESULT_DOUBLE; r.value.dval = (double)(*env)->GetStaticLongField(env, cls, fid); break;
                case 'F': r.type = RESULT_DOUBLE; r.value.dval = (*env)->GetStaticFloatField(env, cls, fid); break;
                case 'D': r.type = RESULT_DOUBLE; r.value.dval = (*env)->GetStaticDoubleField(env, cls, fid); break;
                case 'L': case '[': {
                    jobject val = (*env)->GetStaticObjectField(env, cls, fid);
                    char ret_class[128] = {0};
                    if (task->sig[0] == 'L') {
                        const char* start = task->sig + 1;
                        const char* semi = strchr(start, ';');
                        if (semi) { int len = semi - start; if (len > 127) len = 127; memcpy(ret_class, start, len); }
                    }
                    r = make_result_from_return(env, 'L', ret_class, val, task->callback);
                    break;
                }
                default: r.type = RESULT_VOID; break;
            }
            (*env)->DeleteLocalRef(env, cls);
            break;
        }

        case TASK_GET_SERVICE: {
            jclass ctx_class = (*env)->GetObjectClass(env, g_activity);
            jmethodID getSystemService = (*env)->GetMethodID(env, ctx_class,
                "getSystemService", "(Ljava/lang/String;)Ljava/lang/Object;");
            (*env)->DeleteLocalRef(env, ctx_class);

            jstring jname = (*env)->NewStringUTF(env, task->class_name);
            jobject svc = (*env)->CallObjectMethod(env, g_activity, getSystemService, jname);
            (*env)->DeleteLocalRef(env, jname);
            char* err = get_exception(env);

            if (err || !svc) {
                r.type = RESULT_ERROR;
                r.error = err ? err : strdup("getSystemService failed");
                if (svc) (*env)->DeleteLocalRef(env, svc);
            } else {
                jobject gref = (*env)->NewGlobalRef(env, svc);
                (*env)->DeleteLocalRef(env, svc);
                int h = handle_alloc_global(gref, HANDLE_OBJECT);
                if (h < 0) (*env)->DeleteGlobalRef(env, gref);
                r.type = RESULT_HANDLE;
                r.value.handle = h;
                if (h < 0) r.error = strdup("JNI handle table full");
                r.pin = 1;   /* JS caches service handles by value — don't wrap */
            }
            break;
        }
    }

    if (r.type == RESULT_HANDLE && r.value.handle > 0)
        handle_set_origin(r.value.handle, task->class_name, task->method_name);

    push_result(r);
    free_task(task);
}

/* ---- Launch async task ---- */

static void* worker_thread(void* arg) {
    (void)arg;
    /* Its own name: a thread inherits its creator's, and this one is made on
     * the JS thread, so it otherwise reads as a second "berrry.js". */
    pthread_setname_np(pthread_self(), "berrry.jni");
    JNIEnv* env = NULL;
    JavaVMAttachArgs attach = { JNI_VERSION_1_6, "berrry.jni", NULL };
    (*g_vm)->AttachCurrentThread(g_vm, &env, &attach);

    for (;;) {
        pthread_mutex_lock(&g_work_mutex);
        while (!g_work_stop && !g_work_head) {
            pthread_cond_wait(&g_work_cond, &g_work_mutex);
        }
        if (g_work_stop && !g_work_head) {
            pthread_mutex_unlock(&g_work_mutex);
            break;
        }
        WorkNode* n = g_work_head;
        g_work_head = n->next;
        if (!g_work_head) g_work_tail = NULL;
        pthread_mutex_unlock(&g_work_mutex);

        WorkTask* task = n->task;
        free(n);
        run_work_task(task, env);
    }

    (*g_vm)->DetachCurrentThread(g_vm);
    return NULL;
}

static void ensure_workers_started(void) {
    pthread_mutex_lock(&g_work_mutex);
    if (!g_workers_started) {
        g_work_stop = 0;
        for (int i = 0; i < JNI_WORKER_COUNT; i++) {
            pthread_create(&g_workers[i], NULL, worker_thread, NULL);
        }
        g_workers_started = 1;
        LOGI("JNI worker pool started (%d threads)", JNI_WORKER_COUNT);
    }
    pthread_mutex_unlock(&g_work_mutex);
}

static void launch_task(WorkTask* task) {
    ensure_workers_started();
    WorkNode* n = calloc(1, sizeof(WorkNode));
    if (!n) {
        PendingResult r = {0};
        r.type = RESULT_ERROR;
        r.error = strdup("JNI work queue OOM");
        r.callback = task->callback;
        free_task(task);
        push_result(r);
        return;
    }
    n->task = task;
    pthread_mutex_lock(&g_work_mutex);
    if (g_work_tail) g_work_tail->next = n;
    else g_work_head = n;
    g_work_tail = n;
    pthread_cond_signal(&g_work_cond);
    pthread_mutex_unlock(&g_work_mutex);
}

static void stop_workers(void) {
    pthread_mutex_lock(&g_work_mutex);
    if (!g_workers_started) {
        pthread_mutex_unlock(&g_work_mutex);
        return;
    }
    g_work_stop = 1;
    pthread_cond_broadcast(&g_work_cond);
    pthread_mutex_unlock(&g_work_mutex);

    for (int i = 0; i < JNI_WORKER_COUNT; i++) pthread_join(g_workers[i], NULL);

    pthread_mutex_lock(&g_work_mutex);
    WorkNode* n = g_work_head;
    while (n) {
        WorkNode* next = n->next;
        free_task(n->task);
        free(n);
        n = next;
    }
    g_work_head = NULL;
    g_work_tail = NULL;
    g_workers_started = 0;
    g_work_stop = 0;
    pthread_mutex_unlock(&g_work_mutex);
}

/* ---- JS helpers ---- */

/* Drop whatever exception is pending (the JSC API calls this file made all
 * passed a NULL exception out-param, i.e. swallowed errors). */
static void js_clear_exception(JSContext* ctx) {
    JS_FreeValue(ctx, JS_GetException(ctx));
}

/* A freshly made value, or undefined if making it threw (OOM) -- what a NULL
 * value ref from the JSC constructors amounted to. Never lets JS_EXCEPTION
 * escape into an argument list or a property store. */
static JSValue js_ok(JSContext* ctx, JSValue v) {
    if (JS_IsException(v)) { js_clear_exception(ctx); return JS_UNDEFINED; }
    return v;
}

/* malloc'd UTF-8 copy of a JS string; NULL if val is not a string. */
static char* js_to_cstring(JSContext* ctx, JSValueConst val) {
    if (!JS_IsString(val)) return NULL;
    const char* s = JS_ToCString(ctx, val);
    if (!s) { js_clear_exception(ctx); return NULL; }
    char* buf = strdup(s);
    JS_FreeCString(ctx, s);
    return buf;
}

/* JSValueToNumber(ctx, v, NULL) equivalent: ToNumber, any exception swallowed
 * as NaN. A JniHandle wrapper reads straight from its slot (what its JSC
 * convertToType returned), 0 once disarmed. */
static double js_to_number(JSContext* ctx, JSValueConst v) {
    if (handle_is_wrapper(v)) return (double)handle_wrapper_slot(v);
    double d;
    if (JS_ToFloat64(ctx, &d, v) < 0) {
        js_clear_exception(ctx);
        return NAN;
    }
    return d;
}

/* JSValueToBoolean equivalent. */
static int js_to_bool(JSContext* ctx, JSValueConst v) {
    return JS_ToBool(ctx, v) > 0;
}

/* Owned obj[i]; undefined (exception swallowed) on failure. */
static JSValue js_get_index(JSContext* ctx, JSValueConst obj, uint32_t i) {
    JSValue v = JS_GetPropertyUint32(ctx, obj, i);
    if (JS_IsException(v)) { js_clear_exception(ctx); return JS_UNDEFINED; }
    return v;
}

/* Owned obj[name]; undefined (exception swallowed) on failure. */
static JSValue js_get_prop(JSContext* ctx, JSValueConst obj, const char* name) {
    JSValue v = JS_GetPropertyStr(ctx, obj, name);
    if (JS_IsException(v)) { js_clear_exception(ctx); return JS_UNDEFINED; }
    return v;
}

/* Log + clear the pending exception as "<prefix>: <message>[\n<stack>]". */
static void log_js_exception(JSContext* ctx, const char* prefix) {
    JSValue e = JS_GetException(ctx);
    const char* msg = JS_ToCString(ctx, e);
    if (!msg) js_clear_exception(ctx);
    const char* stack = NULL;
    JSValue sv = JS_UNDEFINED;
    if (JS_IsObject(e)) {
        sv = js_get_prop(ctx, e, "stack");
        if (JS_IsString(sv)) {
            stack = JS_ToCString(ctx, sv);
            if (!stack) js_clear_exception(ctx);
        }
    }
    LOGE("%s: %s%s%s", prefix, msg ? msg : "?",
         stack ? "\n" : "", stack ? stack : "");
    if (stack) JS_FreeCString(ctx, stack);
    if (msg) JS_FreeCString(ctx, msg);
    JS_FreeValue(ctx, sv);
    JS_FreeValue(ctx, e);
}

/* Call fn(argv...) the way JSObjectCallAsFunction(ctx, fn, NULL, ...) did:
 * `this` is the global object. fn is dup'd for the duration, because the
 * callee may release the very slot that owns it (e.g. a proxy callback that
 * calls env.jni.release() on its own handle). A thrown exception is logged
 * under `prefix` and cleared. */
static int js_call_cb(JSContext* ctx, JSValueConst fn, int argc,
                      JSValueConst* argv, const char* prefix) {
    JSValue f = JS_DupValue(ctx, fn);
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue ret = JS_Call(ctx, f, global, argc, argv);
    if (JS_IsException(ret)) log_js_exception(ctx, prefix);
    /* A callback that returns false changed nothing on screen (a sensor
     * sample below the threshold): it asks the pump for no repaint. */
    int repaint = !(JS_IsBool(ret) && !JS_ToBool(ctx, ret));
    JS_FreeValue(ctx, ret);
    JS_FreeValue(ctx, global);
    JS_FreeValue(ctx, f);
    return repaint;
}

/* Throw `new Error(msg)` (JSObjectMakeError equivalent) and return
 * JS_EXCEPTION for the C function to return. */
static JSValue js_throw_error(JSContext* ctx, const char* msg) {
    JSValue err = JS_NewError(ctx);
    if (JS_IsException(err)) return JS_EXCEPTION;   /* OOM already thrown */
    JS_DefinePropertyValueStr(ctx, err, "message", js_ok(ctx, JS_NewString(ctx, msg)),
                              JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
    return JS_Throw(ctx, err);
}

/* Hold a reference to v in cb if v is a JniHandle wrapper (see JsCb.keep). */
static void jscb_keep(JSContext* ctx, JsCb* cb, JSValueConst v) {
    if (!cb || !handle_is_wrapper(v)) return;
    if (cb->nkeep >= (int)(sizeof cb->keep / sizeof cb->keep[0])) return;
    cb->keep[cb->nkeep++] = JS_DupValue(ctx, v);
}

/* Free every JSValue a box owns (fn + kept wrappers); the box stays. */
static void jscb_release_values(JSContext* ctx, JsCb* cb) {
    JS_FreeValue(ctx, cb->fn);
    cb->fn = JS_UNDEFINED;
    for (int i = 0; i < cb->nkeep; i++) JS_FreeValue(ctx, cb->keep[i]);
    cb->nkeep = 0;
}

/* Serialize JS args array into SerArg array (on main/JS thread). Wrapper
 * handles are also kept alive in keep_in (NULL for sync calls). */
static int serialize_args(JSContext* ctx, JSValueConst js_array, ParsedSig* sig,
                          SerArg* out, JsCb* keep_in) {
    if (!JS_IsObject(js_array)) return 0;
    for (int i = 0; i < sig->count; i++) {
        JSValue arg = js_get_index(ctx, js_array, (uint32_t)i);

        switch (sig->types[i]) {
            case 'Z':
                out[i].type = SARG_BOOL;
                out[i].z = js_to_bool(ctx, arg) ? JNI_TRUE : JNI_FALSE;
                break;
            case 'B': case 'C': case 'S': case 'I':
                out[i].type = SARG_INT;
                out[i].i = (jint)js_to_number(ctx, arg);
                break;
            case 'J':
                out[i].type = SARG_LONG;
                out[i].j = (jlong)js_to_number(ctx, arg);
                break;
            case 'F':
                out[i].type = SARG_FLOAT;
                out[i].f = (jfloat)js_to_number(ctx, arg);
                break;
            case 'D':
                out[i].type = SARG_DOUBLE;
                out[i].d = (jdouble)js_to_number(ctx, arg);
                break;
            case 'L':
                if (JS_IsNull(arg) || JS_IsUndefined(arg)) {
                    out[i].type = SARG_NULL;
                } else if (JS_IsString(arg)) {
                    out[i].type = SARG_STRING;
                    out[i].s = js_to_cstring(ctx, arg);
                } else if (JS_IsNumber(arg) || handle_is_wrapper(arg)) {
                    /* Bare int handle, or a GC JniHandle wrapper (returned by
                     * callSync and async callbacks). The wrapper is an object,
                     * so JS_IsNumber is false for it and it must be matched
                     * explicitly -- otherwise it falls to SARG_NULL and a real
                     * object arg (e.g. the Looper for new Handler(Looper)) is
                     * passed as null, throwing NPE inside the constructor. */
                    out[i].type = SARG_HANDLE;
                    out[i].handle = (int)js_to_number(ctx, arg);
                    jscb_keep(ctx, keep_in, arg);
                } else {
                    out[i].type = SARG_NULL;
                }
                break;
            case '[':
                if (JS_IsNumber(arg) || handle_is_wrapper(arg)) {
                    out[i].type = SARG_HANDLE;
                    out[i].handle = (int)js_to_number(ctx, arg);
                    jscb_keep(ctx, keep_in, arg);
                } else {
                    out[i].type = SARG_NULL;
                }
                break;
            default:
                out[i].type = SARG_NULL;
                break;
        }
        JS_FreeValue(ctx, arg);
    }
    return sig->count;
}

/* Helper to register a function on an object (length 0, like
 * JSObjectMakeFunctionWithCallback). */
static void reg_func(JSContext* ctx, JSValueConst obj, const char* name,
                     JSCFunction* cb) {
    JS_SetPropertyStr(ctx, obj, name, JS_NewCFunction(ctx, cb, name, 0));
}

/* Sets obj[name] = val; takes ownership of val. */
static void set_prop(JSContext* ctx, JSValueConst obj, const char* name, JSValue val) {
    JS_SetPropertyStr(ctx, obj, name, val);
}

/* Async callbacks held (JS_DupValue'd) against the CURRENT JS context. Each
 * one lives in a malloc'd JsCb box that rides through the worker task and the
 * pending-result queue; the box is freed when the pump delivers (or drops)
 * the result. Every box is registered here while its JSValue is owned, and
 * the pump only dispatches ones still registered. jni_bridge_forget_js()
 * frees every registered JSValue and empties the set (boxes stay valid but
 * dead); a context swap without forget_js just forgets the set, because the
 * old context -- and with it the values -- is already gone. */
static JsCb** g_live_cbs = NULL;
static int g_live_cb_count = 0;
static int g_live_cb_cap = 0;

/* Returns 1 on success, 0 on OOM. */
static int live_cb_add(JsCb* fn) {
    if (g_live_cb_count >= g_live_cb_cap) {
        int ncap = g_live_cb_cap ? g_live_cb_cap * 2 : 64;
        JsCb** np = realloc(g_live_cbs, ncap * sizeof(JsCb*));
        if (!np) return 0;
        g_live_cbs = np;
        g_live_cb_cap = ncap;
    }
    g_live_cbs[g_live_cb_count++] = fn;
    return 1;
}

/* Removes one registration of fn; returns 1 if it was live. */
static int live_cb_take(JsCb* fn) {
    for (int i = g_live_cb_count - 1; i >= 0; i--) {
        if (g_live_cbs[i] == fn) {
            g_live_cbs[i] = g_live_cbs[--g_live_cb_count];
            return 1;
        }
    }
    return 0;
}

/* Box fn with its own reference. NULL on OOM. */
static JsCb* jscb_new(JSContext* ctx, JSValueConst fn) {
    JsCb* b = malloc(sizeof(JsCb));
    if (!b) return NULL;
    b->fn = JS_DupValue(ctx, fn);
    b->nkeep = 0;
    return b;
}

/* Extract, box and register the callback at args[cb_index]. */
static JsCb* extract_callback(JSContext* ctx, JSValueConst* args,
                              int argc, int cb_index) {
    if (argc <= cb_index) return NULL;
    JSValueConst val = args[cb_index];
    if (!JS_IsObject(val)) return NULL;
    if (!JS_IsFunction(ctx, val)) return NULL;
    JsCb* b = jscb_new(ctx, val);
    if (!b) return NULL;
    if (!live_cb_add(b)) {
        JS_FreeValue(ctx, b->fn);
        free(b);
        return NULL;
    }
    return b;
}

/* ---- JS callback functions ---- */

/* env.jni.findClass(className, callback) */
static JSValue js_jni_findClass(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 2) return JS_UNDEFINED;

    char* name = js_to_cstring(ctx, args[0]);
    if (!name) return JS_UNDEFINED;

    /* Convert dots to slashes */
    for (char* p = name; *p; p++) if (*p == '.') *p = '/';

    JsCb* cb = extract_callback(ctx, args, argc, 1);
    if (!cb) { free(name); return JS_UNDEFINED; }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_FIND_CLASS;
    task->class_name = name;
    task->callback = cb;
    launch_task(task);
    return JS_UNDEFINED;
}

/* env.jni.newObject(classHandle, sig, argsArray, callback) */
static JSValue js_jni_newObject(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 3) return JS_UNDEFINED;

    int cls_h = (int)js_to_number(ctx, args[0]);
    char* sig = js_to_cstring(ctx, args[1]);
    if (!sig) return JS_UNDEFINED;

    ParsedSig ps = parse_sig(sig);

    JSValueConst js_args = JS_UNDEFINED;
    int cb_idx = 2;
    if (argc >= 3 && JS_IsObject(args[2]) && !JS_IsFunction(ctx, args[2])) {
        js_args = args[2];
        cb_idx = 3;
    }

    JsCb* cb = extract_callback(ctx, args, argc, cb_idx);
    if (!cb) { free(sig); return JS_UNDEFINED; }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_NEW_OBJECT;
    jscb_keep(ctx, cb, args[0]);
    task->obj_handle = cls_h;
    task->sig = sig;
    task->callback = cb;
    if (JS_IsObject(js_args)) task->arg_count = serialize_args(ctx, js_args, &ps, task->args, cb);
    launch_task(task);
    return JS_UNDEFINED;
}

/* env.jni.call(objHandle, methodName, sig, argsArray, callback) */
static JSValue js_jni_call(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 4) return JS_UNDEFINED;

    int obj_h = (int)js_to_number(ctx, args[0]);
    char* method_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!method_name || !sig) { free(method_name); free(sig); return JS_UNDEFINED; }

    ParsedSig ps = parse_sig(sig);

    JSValueConst js_args = JS_UNDEFINED;
    int cb_idx = 3;
    if (argc >= 4 && JS_IsObject(args[3]) && !JS_IsFunction(ctx, args[3])) {
        js_args = args[3];
        cb_idx = 4;
    }

    JsCb* cb = extract_callback(ctx, args, argc, cb_idx);
    if (!cb) { free(method_name); free(sig); return JS_UNDEFINED; }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_CALL;
    jscb_keep(ctx, cb, args[0]);
    task->obj_handle = obj_h;
    task->method_name = method_name;
    task->sig = sig;
    task->callback = cb;
    if (JS_IsObject(js_args)) task->arg_count = serialize_args(ctx, js_args, &ps, task->args, cb);
    launch_task(task);
    return JS_UNDEFINED;
}

/* env.jni.callStatic(className, methodName, sig, argsArray, callback) */
static JSValue js_jni_callStatic(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 4) return JS_UNDEFINED;

    char* class_name = js_to_cstring(ctx, args[0]);
    char* method_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!class_name || !method_name || !sig) {
        free(class_name); free(method_name); free(sig);
        return JS_UNDEFINED;
    }

    for (char* p = class_name; *p; p++) if (*p == '.') *p = '/';

    ParsedSig ps = parse_sig(sig);

    JSValueConst js_args = JS_UNDEFINED;
    int cb_idx = 3;
    if (argc >= 4 && JS_IsObject(args[3]) && !JS_IsFunction(ctx, args[3])) {
        js_args = args[3];
        cb_idx = 4;
    }

    JsCb* cb = extract_callback(ctx, args, argc, cb_idx);
    if (!cb) { free(class_name); free(method_name); free(sig); return JS_UNDEFINED; }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_CALL_STATIC;
    task->class_name = class_name;
    task->method_name = method_name;
    task->sig = sig;
    task->callback = cb;
    if (JS_IsObject(js_args)) task->arg_count = serialize_args(ctx, js_args, &ps, task->args, cb);
    launch_task(task);
    return JS_UNDEFINED;
}

/* env.jni.getField(objHandle, fieldName, sig, callback) */
static JSValue js_jni_getField(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 4) return JS_UNDEFINED;

    int obj_h = (int)js_to_number(ctx, args[0]);
    char* field_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!field_name || !sig) { free(field_name); free(sig); return JS_UNDEFINED; }

    JsCb* cb = extract_callback(ctx, args, argc, 3);
    if (!cb) { free(field_name); free(sig); return JS_UNDEFINED; }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_GET_FIELD;
    jscb_keep(ctx, cb, args[0]);
    task->obj_handle = obj_h;
    task->method_name = field_name; /* reuse field for field name */
    task->sig = sig;
    task->callback = cb;
    launch_task(task);
    return JS_UNDEFINED;
}

/* env.jni.getStaticField(className, fieldName, sig, callback) */
static JSValue js_jni_getStaticField(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 4) return JS_UNDEFINED;

    char* class_name = js_to_cstring(ctx, args[0]);
    char* field_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!class_name || !field_name || !sig) {
        free(class_name); free(field_name); free(sig);
        return JS_UNDEFINED;
    }

    for (char* p = class_name; *p; p++) if (*p == '.') *p = '/';

    JsCb* cb = extract_callback(ctx, args, argc, 3);
    if (!cb) { free(class_name); free(field_name); free(sig); return JS_UNDEFINED; }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_GET_STATIC_FIELD;
    task->class_name = class_name;
    task->method_name = field_name;
    task->sig = sig;
    task->callback = cb;
    launch_task(task);
    return JS_UNDEFINED;
}

/* env.jni.getService(name, callback) */
static JSValue js_jni_getService(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 2) return JS_UNDEFINED;

    char* svc_name = js_to_cstring(ctx, args[0]);
    if (!svc_name) return JS_UNDEFINED;

    JsCb* cb = extract_callback(ctx, args, argc, 1);
    if (!cb) { free(svc_name); return JS_UNDEFINED; }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_GET_SERVICE;
    task->class_name = svc_name;
    task->callback = cb;
    launch_task(task);
    return JS_UNDEFINED;
}

/* env.jni.release(handle) — sync, no JNI work */
/* env.jni.pin(handle) -> int. Detach a GC wrapper from its slot and hand back
 * the bare slot number, so JS can park a long-lived object (a MediaPlayer that
 * must outlive the widget and survive hot reload) in env.cache/cacheShared,
 * which only hold JSON. A pinned handle is never freed by GC: the owner must
 * env.jni.release(n) it. Passing a number (already pinned) returns it as is. */
static JSValue js_jni_pin(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    (void)thisObject;
    if (argc < 1) return JS_NewInt32(ctx, 0);
    int h = (int)js_to_number(ctx, args[0]);
    if (handle_is_wrapper(args[0]))
        JS_SetOpaque((JSValue)args[0], NULL);   /* finalizer now a no-op */
    return JS_NewInt32(ctx, h > 0 ? h : 0);
}

/* env.jni.stats() -> {used, max, origins: {origin: n}}: how full the handle
 * table is, by provenance, so a leak shows up long before "table full"
 * (vibe-data system jni). A snapshot without the lock: diagnostics only. */
static JSValue js_jni_stats(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    (void)thisObject; (void)argc; (void)args;
    JSValue out = JS_NewObject(ctx), origins = JS_NewObject(ctx);
    int used = 0;
    for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) {
        if (g_handles[i].type == HANDLE_NONE) continue;
        used++;
        char o[sizeof g_handles[i].origin];
        memcpy(o, g_handles[i].origin, sizeof o);
        o[sizeof o - 1] = '\0';
        const char* key = o[0] ? o : "?";
        JSValue cur = JS_GetPropertyStr(ctx, origins, key);
        int n = JS_IsNumber(cur) ? (int)js_to_number(ctx, cur) : 0;
        JS_FreeValue(ctx, cur);
        JS_SetPropertyStr(ctx, origins, key, JS_NewInt32(ctx, n + 1));
    }
    JS_SetPropertyStr(ctx, out, "used", JS_NewInt32(ctx, used));
    JS_SetPropertyStr(ctx, out, "max", JS_NewInt32(ctx, JNI_BRIDGE_MAX_HANDLES - 1));
    JS_SetPropertyStr(ctx, out, "origins", origins);
    return out;
}

static JSValue js_jni_release(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 1) return JS_UNDEFINED;
    int h = (int)js_to_number(ctx, args[0]);

    /* If a GC wrapper was passed, disarm its finalizer so it can't later free a
     * slot index that release() is freeing now (and may get reallocated). */
    if (handle_is_wrapper(args[0]))
        JS_SetOpaque((JSValue)args[0], NULL);

    JNIEnv* env;
    int attached = 0;
    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }
    handle_free(env, h);
    if (attached) (*g_vm)->DetachCurrentThread(g_vm);
    return JS_UNDEFINED;
}

/* env.jni.getActivity() — sync, returns a single cached handle.
 *
 * The activity handle stores a NewGlobalRef(g_activity), whose pointer never
 * equals g_activity, so the old "find existing" scan (g_handles[i].ref ==
 * g_activity) never matched and every call leaked a fresh slot. Since the
 * handle is returned as a bare int (no GC wrapper) and callers treat it as
 * cached (never release), that leak was permanent and invisible to the GC
 * canary — the terminal watchdog alone exhausted the 256-slot table in minutes.
 * Cache the slot index and reuse it. */
static int g_activity_handle = 0;
static JSValue js_jni_getActivity(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (!g_activity) return JS_NewInt32(ctx, -1);

    /* Reuse the cached slot if still live (survives if a caller released it). */
    if (g_activity_handle > 0 && handle_get(g_activity_handle) != NULL)
        return JS_NewInt32(ctx, g_activity_handle);

    /* Allocate once, then remember it. */
    JNIEnv* env;
    int attached = 0;
    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }
    jobject gref = (*env)->NewGlobalRef(env, g_activity);
    int h = handle_alloc_global(gref, HANDLE_OBJECT);
    if (h < 0) (*env)->DeleteGlobalRef(env, gref);
    if (attached) (*g_vm)->DetachCurrentThread(g_vm);
    if (h > 0) { g_activity_handle = h; handle_set_origin(h, "getActivity", NULL); }
    return JS_NewInt32(ctx, h);
}

/* ---- Array operations (async) ---- */

/* env.jni.newArray(type, length, callback)
 * type: "int", "long", "float", "double", "boolean", "byte", "char", "short"
 *       or a class name like "java/lang/String" for object arrays
 */
static void* array_worker(void* arg) {
    WorkTask* task = (WorkTask*)arg;
    PendingResult r = {0};
    r.callback = task->callback;

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    int len = task->obj_handle; /* reused for array length */
    jarray arr = NULL;

    if (strcmp(task->class_name, "int") == 0) {
        arr = (jarray)(*env)->NewIntArray(env, len);
    } else if (strcmp(task->class_name, "long") == 0) {
        arr = (jarray)(*env)->NewLongArray(env, len);
    } else if (strcmp(task->class_name, "float") == 0) {
        arr = (jarray)(*env)->NewFloatArray(env, len);
    } else if (strcmp(task->class_name, "double") == 0) {
        arr = (jarray)(*env)->NewDoubleArray(env, len);
    } else if (strcmp(task->class_name, "boolean") == 0) {
        arr = (jarray)(*env)->NewBooleanArray(env, len);
    } else if (strcmp(task->class_name, "byte") == 0) {
        arr = (jarray)(*env)->NewByteArray(env, len);
    } else if (strcmp(task->class_name, "char") == 0) {
        arr = (jarray)(*env)->NewCharArray(env, len);
    } else if (strcmp(task->class_name, "short") == 0) {
        arr = (jarray)(*env)->NewShortArray(env, len);
    } else {
        /* Object array */
        jclass cls = find_app_class(env, task->class_name);
        char* err = get_exception(env);
        if (err || !cls) {
            r.type = RESULT_ERROR;
            r.error = err ? err : strdup("FindClass failed for array");
            (*g_vm)->DetachCurrentThread(g_vm);
            push_result(r);
            free_task(task);
            return NULL;
        }
        arr = (jarray)(*env)->NewObjectArray(env, len, cls, NULL);
        (*env)->DeleteLocalRef(env, cls);
    }

    char* err = get_exception(env);
    if (err || !arr) {
        r.type = RESULT_ERROR;
        r.error = err ? err : strdup("NewArray failed");
    } else {
        /* If newArray was called with a values array (overload), populate
         * the freshly-allocated array before promoting to a global ref. */
        if (task->arg_count > 0) {
            int n = task->arg_count < len ? task->arg_count : len;
            for (int i = 0; i < n; i++) {
                SerArg* v = &task->args[i];
                switch (v->type) {
                    case SARG_INT: {
                        jint x = v->i;
                        (*env)->SetIntArrayRegion(env, (jintArray)arr, i, 1, &x);
                        break;
                    }
                    case SARG_LONG: {
                        jlong x = v->j;
                        (*env)->SetLongArrayRegion(env, (jlongArray)arr, i, 1, &x);
                        break;
                    }
                    case SARG_FLOAT: {
                        jfloat x = v->f;
                        (*env)->SetFloatArrayRegion(env, (jfloatArray)arr, i, 1, &x);
                        break;
                    }
                    case SARG_DOUBLE: {
                        jdouble x = v->d;
                        (*env)->SetDoubleArrayRegion(env, (jdoubleArray)arr, i, 1, &x);
                        break;
                    }
                    case SARG_BOOL: {
                        jboolean x = v->z;
                        (*env)->SetBooleanArrayRegion(env, (jbooleanArray)arr, i, 1, &x);
                        break;
                    }
                    case SARG_STRING: {
                        jstring s = v->s ? (*env)->NewStringUTF(env, v->s) : NULL;
                        (*env)->SetObjectArrayElement(env, (jobjectArray)arr, i, s);
                        if (s) (*env)->DeleteLocalRef(env, s);
                        break;
                    }
                    case SARG_HANDLE: {
                        jobject o = handle_get(v->handle);
                        (*env)->SetObjectArrayElement(env, (jobjectArray)arr, i, o);
                        break;
                    }
                    case SARG_NULL:
                        (*env)->SetObjectArrayElement(env, (jobjectArray)arr, i, NULL);
                        break;
                }
            }
            char* err2 = get_exception(env);
            if (err2) {
                r.type = RESULT_ERROR;
                r.error = err2;
                (*env)->DeleteLocalRef(env, arr);
                arr = NULL;
            }
        }

        if (arr) {
            jobject gref = (*env)->NewGlobalRef(env, arr);
            (*env)->DeleteLocalRef(env, arr);
            int h = handle_alloc_global(gref, HANDLE_OBJECT);
            if (h < 0) (*env)->DeleteGlobalRef(env, gref);
            else handle_set_origin(h, task->class_name, "newArray");
            r.type = RESULT_HANDLE;
            r.value.handle = h;
            if (h < 0) r.error = strdup("JNI handle table full");
        }
    }

    (*g_vm)->DetachCurrentThread(g_vm);
    push_result(r);
    free_task(task);
    return NULL;
}

/* env.jni.newArray(type, lengthOrValues, callback)
 *
 * Two forms:
 *   newArray("long", 8, cb)              — alloc empty long[8]
 *   newArray("java/lang/String",
 *            ["a","b","c"], cb)          — alloc + populate from JS array
 *
 * The values-array form is capped at MAX_ARGS entries. For larger arrays,
 * use the length form and follow up with setElement calls.
 */
static JSValue js_jni_newArray(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 3) return JS_UNDEFINED;

    char* type = js_to_cstring(ctx, args[0]);
    if (!type) return JS_UNDEFINED;

    int length = 0;
    JSValueConst val_arr = JS_UNDEFINED;
    int has_vals = 0;
    if (JS_IsNumber(args[1])) {
        length = (int)js_to_number(ctx, args[1]);
    } else if (JS_IsObject(args[1])) {
        val_arr = args[1];
        has_vals = 1;
        JSValue lv = js_get_prop(ctx, val_arr, "length");
        length = (int)js_to_number(ctx, lv);
        JS_FreeValue(ctx, lv);
        if (length > MAX_ARGS) {
            LOGE("newArray: values overload capped at %d, got %d",
                 MAX_ARGS, length);
            free(type);
            return JS_UNDEFINED;
        }
    }
    if (length < 0) { free(type); return JS_UNDEFINED; }

    JsCb* cb = extract_callback(ctx, args, argc, 2);
    if (!cb) { free(type); return JS_UNDEFINED; }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->class_name = type;
    task->obj_handle = length;
    task->callback = cb;

    /* Serialize values when called with the array overload. Type coercion
     * follows the declared element type so primitive arrays get jint/jlong
     * etc., and object arrays get strings, handles, or null. */
    if (has_vals) {
        int is_int = (strcmp(type, "int") == 0 || strcmp(type, "byte") == 0
                   || strcmp(type, "char") == 0 || strcmp(type, "short") == 0);
        int is_long = strcmp(type, "long") == 0;
        int is_float = strcmp(type, "float") == 0;
        int is_double = strcmp(type, "double") == 0;
        int is_bool = strcmp(type, "boolean") == 0;
        int is_prim = is_int || is_long || is_float || is_double || is_bool;

        for (int i = 0; i < length; i++) {
            JSValue v = js_get_index(ctx, val_arr, (uint32_t)i);
            SerArg* a = &task->args[i];
            if (JS_IsNull(v) || JS_IsUndefined(v)) {
                a->type = SARG_NULL;
            } else if (JS_IsString(v)) {
                a->type = SARG_STRING;
                a->s = js_to_cstring(ctx, v);
            } else if (JS_IsBool(v)) {
                a->type = is_prim ? SARG_BOOL : SARG_NULL;
                a->z = js_to_bool(ctx, v) ? JNI_TRUE : JNI_FALSE;
            } else if (JS_IsNumber(v)) {
                double n = js_to_number(ctx, v);
                if (is_int)        { a->type = SARG_INT;    a->i = (jint)n; }
                else if (is_long)  { a->type = SARG_LONG;   a->j = (jlong)n; }
                else if (is_float) { a->type = SARG_FLOAT;  a->f = (jfloat)n; }
                else if (is_double){ a->type = SARG_DOUBLE; a->d = (jdouble)n; }
                else if (is_bool)  { a->type = SARG_BOOL;
                                     a->z = n ? JNI_TRUE : JNI_FALSE; }
                else               { a->type = SARG_HANDLE;
                                     a->handle = (int)n; }
            } else {
                a->type = SARG_NULL;
            }
            JS_FreeValue(ctx, v);
        }
        task->arg_count = length;
    }

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, array_worker, task);
    pthread_attr_destroy(&attr);
    return JS_UNDEFINED;
}

/* env.jni.setElement(arrayHandle, index, value, callback)
 * For primitive arrays, value is a number/bool.
 * For object arrays, value is a handle or string.
 */
static void* set_element_worker(void* arg) {
    WorkTask* task = (WorkTask*)arg;
    PendingResult r = {0};
    r.callback = task->callback;
    r.type = RESULT_VOID;

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    jarray arr = (jarray)handle_get(task->obj_handle);
    if (!arr) {
        r.type = RESULT_ERROR;
        r.error = strdup("Invalid array handle");
        (*g_vm)->DetachCurrentThread(g_vm);
        push_result(r);
        free_task(task);
        return NULL;
    }

    int idx = task->args[0].i; /* index stored in first arg */
    SerArg* val = &task->args[1]; /* value stored in second arg */

    /* Detect array type by trying operations */
    if (val->type == SARG_LONG) {
        jlong v = val->j;
        (*env)->SetLongArrayRegion(env, (jlongArray)arr, idx, 1, &v);
    } else if (val->type == SARG_INT) {
        jint v = val->i;
        (*env)->SetIntArrayRegion(env, (jintArray)arr, idx, 1, &v);
    } else if (val->type == SARG_FLOAT) {
        jfloat v = val->f;
        (*env)->SetFloatArrayRegion(env, (jfloatArray)arr, idx, 1, &v);
    } else if (val->type == SARG_DOUBLE) {
        jdouble v = val->d;
        (*env)->SetDoubleArrayRegion(env, (jdoubleArray)arr, idx, 1, &v);
    } else if (val->type == SARG_BOOL) {
        jboolean v = val->z;
        (*env)->SetBooleanArrayRegion(env, (jbooleanArray)arr, idx, 1, &v);
    } else if (val->type == SARG_STRING) {
        jstring jstr = val->s ? (*env)->NewStringUTF(env, val->s) : NULL;
        (*env)->SetObjectArrayElement(env, (jobjectArray)arr, idx, jstr);
        if (jstr) (*env)->DeleteLocalRef(env, jstr);
    } else if (val->type == SARG_HANDLE) {
        jobject obj = handle_get(val->handle);
        (*env)->SetObjectArrayElement(env, (jobjectArray)arr, idx, obj);
    } else if (val->type == SARG_NULL) {
        (*env)->SetObjectArrayElement(env, (jobjectArray)arr, idx, NULL);
    }

    char* err = get_exception(env);
    if (err) {
        r.type = RESULT_ERROR;
        r.error = err;
    }

    (*g_vm)->DetachCurrentThread(g_vm);
    push_result(r);
    free_task(task);
    return NULL;
}

static JSValue js_jni_setElement(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 3) return JS_UNDEFINED;

    int arr_h = (int)js_to_number(ctx, args[0]);
    int index = (int)js_to_number(ctx, args[1]);
    JSValueConst val = args[2];

    int cb_idx = 3;
    /* Determine value type from sig hint (4th arg) or auto-detect */
    char* type_hint = NULL;
    if (argc >= 4 && JS_IsString(args[3])) {
        type_hint = js_to_cstring(ctx, args[3]);
        cb_idx = 4;
    }

    JsCb* cb = extract_callback(ctx, args, argc, cb_idx);
    jscb_keep(ctx, cb, args[0]);   /* no-op without a callback */

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->obj_handle = arr_h;
    task->arg_count = 2;
    task->args[0].type = SARG_INT;
    task->args[0].i = index;
    task->callback = cb;

    /* Serialize value */
    if (JS_IsBool(val)) {
        task->args[1].type = SARG_BOOL;
        task->args[1].z = js_to_bool(ctx, val) ? JNI_TRUE : JNI_FALSE;
    } else if (JS_IsString(val)) {
        task->args[1].type = SARG_STRING;
        task->args[1].s = js_to_cstring(ctx, val);
    } else if (JS_IsNull(val) || JS_IsUndefined(val)) {
        task->args[1].type = SARG_NULL;
    } else if (JS_IsNumber(val)) {
        double n = js_to_number(ctx, val);
        if (type_hint && strcmp(type_hint, "long") == 0) {
            task->args[1].type = SARG_LONG;
            task->args[1].j = (jlong)n;
        } else if (type_hint && strcmp(type_hint, "float") == 0) {
            task->args[1].type = SARG_FLOAT;
            task->args[1].f = (jfloat)n;
        } else if (type_hint && strcmp(type_hint, "double") == 0) {
            task->args[1].type = SARG_DOUBLE;
            task->args[1].d = (jdouble)n;
        } else if (type_hint && strcmp(type_hint, "handle") == 0) {
            task->args[1].type = SARG_HANDLE;
            task->args[1].handle = (int)n;
        } else {
            /* Default: if it looks like it could be a handle (small int),
               treat as int for primitive arrays */
            task->args[1].type = SARG_LONG;
            task->args[1].j = (jlong)n;
        }
    } else {
        task->args[1].type = SARG_NULL;
    }

    free(type_hint);

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, set_element_worker, task);
    pthread_attr_destroy(&attr);
    return JS_UNDEFINED;
}

/* env.jni.getArrayLength(arrayHandle) — sync, just reads length */
static JSValue js_jni_getArrayLength(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 1) return JS_NewInt32(ctx, -1);
    int h = (int)js_to_number(ctx, args[0]);
    jarray arr = (jarray)handle_get(h);
    if (!arr) return JS_NewInt32(ctx, -1);

    JNIEnv* env;
    int att = 0;
    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        att = 1;
    }
    jsize len = (*env)->GetArrayLength(env, arr);
    if (att) (*g_vm)->DetachCurrentThread(g_vm);
    return JS_NewInt32(ctx, len);
}

/* ---- Sync result → JSValue (for callSync / callStaticSync) ----
 * An error throws `new Error(msg)` and returns JS_EXCEPTION, which the caller
 * must return as-is (after its own cleanup). */

static JSValue pending_to_jsvalue(JSContext* ctx, PendingResult* r) {
    if (r->error) {
        JSValue ex = js_throw_error(ctx, r->error);
        free(r->error);
        return ex;
    }
    switch (r->type) {
        case RESULT_HANDLE: return r->pin ? JS_NewInt32(ctx, r->value.handle)
                                          : handle_to_js(ctx, r->value.handle);
        case RESULT_INT:    return JS_NewInt32(ctx, r->value.ival);
        case RESULT_DOUBLE: return JS_NewFloat64(ctx, r->value.dval);
        case RESULT_BOOL:   return JS_NewBool(ctx, r->value.bval);
        case RESULT_STRING: {
            JSValue v = JS_NewString(ctx, r->value.sval ? r->value.sval : "");
            free(r->value.sval);
            return v;
        }
        case RESULT_VOID:
        case RESULT_ERROR:
        default: return JS_UNDEFINED;
    }
}

/* env.jni.callSync(handle, name, sig, args) — blocks the JS thread until the
 * JNI call returns. Reserved for non-blocking getters; per-frame work. */
static JSValue js_jni_callSync(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 3) return JS_UNDEFINED;
    int obj_h = (int)js_to_number(ctx, args[0]);
    char* name = js_to_cstring(ctx, args[1]);
    char* sig  = js_to_cstring(ctx, args[2]);
    if (!name || !sig) { free(name); free(sig); return JS_UNDEFINED; }
    ParsedSig ps = parse_sig(sig);

    JSValueConst js_args = JS_UNDEFINED;
    if (argc >= 4 && JS_IsObject(args[3])) {
        if (!JS_IsFunction(ctx, args[3])) js_args = args[3];
    }
    SerArg sargs[MAX_ARGS]; memset(sargs, 0, sizeof(sargs));
    int n = JS_IsObject(js_args) ? serialize_args(ctx, js_args, &ps, sargs, NULL) : 0;

    int att; JNIEnv* env = jni_bridge_get_env(&att);
    JSValue ret = JS_UNDEFINED;
    if (!env) {
        free(name); free(sig);
        for (int i = 0; i < n; i++) if (sargs[i].type == SARG_STRING) free(sargs[i].s);
        return ret;
    }
    jobject obj = handle_get(obj_h);
    if (!obj) {
        ret = js_throw_error(ctx, "callSync: invalid handle");
    } else {
        jclass cls = (*env)->GetObjectClass(env, obj);
        jmethodID mid = (*env)->GetMethodID(env, cls, name, sig);
        (*env)->DeleteLocalRef(env, cls);
        char* err = get_exception(env);
        if (err || !mid) {
            PendingResult r = {0};
            r.error = err ? err : strdup("method not found");
            ret = pending_to_jsvalue(ctx, &r);
        } else {
            jvalue jv[MAX_ARGS] = {0};
            marshal_args(env, sargs, n, &ps, jv);
            PendingResult r = do_instance_call(env, obj, mid, jv, &ps, NULL);
            cleanup_marshal(env, sargs, n, jv);
            ret = pending_to_jsvalue(ctx, &r);
        }
    }
    jni_bridge_release_env(att);
    for (int i = 0; i < n; i++) if (sargs[i].type == SARG_STRING) free(sargs[i].s);
    free(name); free(sig);
    return ret;
}

/* env.jni.callStaticSync(className, name, sig, args) */
static JSValue js_jni_callStaticSync(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 3) return JS_UNDEFINED;
    char* cname = js_to_cstring(ctx, args[0]);
    char* name  = js_to_cstring(ctx, args[1]);
    char* sig   = js_to_cstring(ctx, args[2]);
    if (!cname || !name || !sig) {
        free(cname); free(name); free(sig);
        return JS_UNDEFINED;
    }
    for (char* p = cname; *p; p++) if (*p == '.') *p = '/';
    ParsedSig ps = parse_sig(sig);

    JSValueConst js_args = JS_UNDEFINED;
    if (argc >= 4 && JS_IsObject(args[3])) {
        if (!JS_IsFunction(ctx, args[3])) js_args = args[3];
    }
    SerArg sargs[MAX_ARGS]; memset(sargs, 0, sizeof(sargs));
    int n = JS_IsObject(js_args) ? serialize_args(ctx, js_args, &ps, sargs, NULL) : 0;

    int att; JNIEnv* env = jni_bridge_get_env(&att);
    JSValue ret = JS_UNDEFINED;
    if (!env) goto done;
    {
        jclass cls = find_app_class(env, cname);
        char* err = get_exception(env);
        if (err || !cls) {
            PendingResult r = {0};
            r.error = err ? err : strdup("FindClass failed");
            ret = pending_to_jsvalue(ctx, &r);
        } else {
            jmethodID mid = (*env)->GetStaticMethodID(env, cls, name, sig);
            err = get_exception(env);
            if (err || !mid) {
                PendingResult r = {0};
                r.error = err ? err : strdup("static method not found");
                ret = pending_to_jsvalue(ctx, &r);
            } else {
                jvalue jv[MAX_ARGS] = {0};
                marshal_args(env, sargs, n, &ps, jv);
                PendingResult r = do_static_call(env, cls, mid, jv, &ps, NULL);
                cleanup_marshal(env, sargs, n, jv);
                ret = pending_to_jsvalue(ctx, &r);
            }
            (*env)->DeleteLocalRef(env, cls);
        }
    }
    jni_bridge_release_env(att);
done:
    for (int i = 0; i < n; i++) if (sargs[i].type == SARG_STRING) free(sargs[i].s);
    free(cname); free(name); free(sig);
    return ret;
}

/* Class ids of Uint8ClampedArray / Uint8Array. QuickJS does not export them,
 * but they are fixed per build (JS_NewTypedArray maps JSTypedArrayEnum onto
 * consecutive class ids), so probe once with a zero-length array. */
static JSClassID g_u8c_class_id = 0;

/* JSValueGetTypedArrayType == Uint8Array/Uint8ClampedArray plus
 * JSObjectGetTypedArrayBytesPtr/Length. Returns 0 if v is not such a view;
 * otherwise 1 with out_ptr/out_len set (NULL/0 for a detached or
 * out-of-bounds view). */
static int js_uint8_view(JSContext* ctx, JSValueConst v,
                         uint8_t** out_ptr, size_t* out_len) {
    *out_ptr = NULL;
    *out_len = 0;
    if (!JS_IsObject(v)) return 0;
    if (!g_u8c_class_id) {
        JSValue zero = JS_NewInt32(ctx, 0);
        JSValue probe = JS_NewTypedArray(ctx, 1, &zero, JS_TYPED_ARRAY_UINT8C);
        if (JS_IsException(probe)) { js_clear_exception(ctx); return 0; }
        g_u8c_class_id = JS_GetClassID(probe);
        JS_FreeValue(ctx, probe);
    }
    JSClassID cid = JS_GetClassID(v);
    if (cid != g_u8c_class_id &&
        cid != g_u8c_class_id + (JS_TYPED_ARRAY_UINT8 - JS_TYPED_ARRAY_UINT8C))
        return 0;
    size_t off = 0, blen = 0;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, v, &off, &blen, NULL);
    if (JS_IsException(buf)) { js_clear_exception(ctx); return 1; }
    size_t abuf_len = 0;
    /* The view keeps its buffer alive, so the pointer outlives `buf`. */
    uint8_t* base = JS_GetArrayBuffer(ctx, &abuf_len, buf);
    JS_FreeValue(ctx, buf);
    if (!base) { js_clear_exception(ctx); return 1; }
    if (off > abuf_len || blen > abuf_len - off) return 1;
    *out_ptr = base + off;
    *out_len = blen;
    return 1;
}

/* ---- env.jni.readBuffer(handle, uint8array) → bytes copied ---- */

static JSValue js_jni_readBuffer(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 2) return JS_NewInt32(ctx, 0);
    int h = (int)js_to_number(ctx, args[0]);
    if (!JS_IsObject(args[1])) return JS_NewInt32(ctx, 0);
    uint8_t* dst = NULL;
    size_t cap = 0;
    if (!js_uint8_view(ctx, args[1], &dst, &cap))
        return JS_NewInt32(ctx, 0);
    if (!dst || cap == 0) return JS_NewInt32(ctx, 0);

    int att; JNIEnv* env = jni_bridge_get_env(&att);
    if (!env) return JS_NewInt32(ctx, 0);
    jobject obj = handle_get(h);
    size_t copied = 0;
    if (!obj) { jni_bridge_release_env(att); return JS_NewInt32(ctx, 0); }

    jclass byteArrC = (*env)->FindClass(env, "[B");
    if (byteArrC && (*env)->IsInstanceOf(env, obj, byteArrC)) {
        jbyteArray ba = (jbyteArray)obj;
        jsize blen = (*env)->GetArrayLength(env, ba);
        jsize n = (jsize)((size_t)blen < cap ? (size_t)blen : cap);
        (*env)->GetByteArrayRegion(env, ba, 0, n, (jbyte*)dst);
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        else copied = (size_t)n;
    } else {
        /* Assume java.nio.ByteBuffer. Try the direct-address fast path; fall
         * back to ByteBuffer.array() for heap buffers. */
        void* addr = (*env)->GetDirectBufferAddress(env, obj);
        jclass bbC = (*env)->GetObjectClass(env, obj);
        jmethodID remM = (*env)->GetMethodID(env, bbC, "remaining", "()I");
        jmethodID posM = (*env)->GetMethodID(env, bbC, "position",  "()I");
        jint remaining = remM ? (*env)->CallIntMethod(env, obj, remM) : 0;
        jint position  = posM ? (*env)->CallIntMethod(env, obj, posM) : 0;
        if (remaining < 0) remaining = 0;
        if (addr) {
            size_t n = (size_t)remaining < cap ? (size_t)remaining : cap;
            memcpy(dst, (uint8_t*)addr + position, n);
            copied = n;
        } else {
            jmethodID arrM = (*env)->GetMethodID(env, bbC, "array", "()[B");
            jmethodID aoM  = (*env)->GetMethodID(env, bbC, "arrayOffset", "()I");
            if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
            if (arrM) {
                jbyteArray ba = (jbyteArray)(*env)->CallObjectMethod(env, obj, arrM);
                jint ao = aoM ? (*env)->CallIntMethod(env, obj, aoM) : 0;
                if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
                if (ba) {
                    size_t n = (size_t)remaining < cap ? (size_t)remaining : cap;
                    (*env)->GetByteArrayRegion(env, ba, ao + position, (jsize)n,
                                                (jbyte*)dst);
                    if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
                    else copied = n;
                    (*env)->DeleteLocalRef(env, ba);
                }
            }
        }
        (*env)->DeleteLocalRef(env, bbC);
    }
    if (byteArrC) (*env)->DeleteLocalRef(env, byteArrC);
    jni_bridge_release_env(att);
    return JS_NewFloat64(ctx, (double)copied);
}

/* ---- env.jni.writeBuffer(handle, uint8array) → bytes written ----
 * Mirror of readBuffer: copies JS bytes INTO a Java byte[] or ByteBuffer.
 * Needed to hand a JS-built buffer (e.g. NV21 frame) to a Java API. */
static JSValue js_jni_writeBuffer(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 2) return JS_NewInt32(ctx, 0);
    int h = (int)js_to_number(ctx, args[0]);
    if (!JS_IsObject(args[1])) return JS_NewInt32(ctx, 0);
    uint8_t* src = NULL;
    size_t slen = 0;
    if (!js_uint8_view(ctx, args[1], &src, &slen))
        return JS_NewInt32(ctx, 0);
    if (!src || slen == 0) return JS_NewInt32(ctx, 0);

    int att; JNIEnv* env = jni_bridge_get_env(&att);
    if (!env) return JS_NewInt32(ctx, 0);
    jobject obj = handle_get(h);
    size_t wrote = 0;
    if (!obj) { jni_bridge_release_env(att); return JS_NewInt32(ctx, 0); }

    jclass byteArrC = (*env)->FindClass(env, "[B");
    if (byteArrC && (*env)->IsInstanceOf(env, obj, byteArrC)) {
        jbyteArray ba = (jbyteArray)obj;
        jsize blen = (*env)->GetArrayLength(env, ba);
        jsize n = (jsize)((size_t)blen < slen ? (size_t)blen : slen);
        (*env)->SetByteArrayRegion(env, ba, 0, n, (const jbyte*)src);
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        else wrote = (size_t)n;
    } else {
        void* addr = (*env)->GetDirectBufferAddress(env, obj);
        jclass bbC = (*env)->GetObjectClass(env, obj);
        jmethodID remM = (*env)->GetMethodID(env, bbC, "remaining", "()I");
        jmethodID posM = (*env)->GetMethodID(env, bbC, "position",  "()I");
        jint remaining = remM ? (*env)->CallIntMethod(env, obj, remM) : 0;
        jint position  = posM ? (*env)->CallIntMethod(env, obj, posM) : 0;
        if (remaining < 0) remaining = 0;
        if (addr) {
            size_t n = (size_t)remaining < slen ? (size_t)remaining : slen;
            memcpy((uint8_t*)addr + position, src, n);
            wrote = n;
        } else {
            jmethodID arrM = (*env)->GetMethodID(env, bbC, "array", "()[B");
            jmethodID aoM  = (*env)->GetMethodID(env, bbC, "arrayOffset", "()I");
            if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
            if (arrM) {
                jbyteArray ba = (jbyteArray)(*env)->CallObjectMethod(env, obj, arrM);
                jint ao = aoM ? (*env)->CallIntMethod(env, obj, aoM) : 0;
                if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
                if (ba) {
                    size_t n = (size_t)remaining < slen ? (size_t)remaining : slen;
                    (*env)->SetByteArrayRegion(env, ba, ao + position, (jsize)n,
                                                (const jbyte*)src);
                    if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
                    else wrote = n;
                    (*env)->DeleteLocalRef(env, ba);
                }
            }
        }
        (*env)->DeleteLocalRef(env, bbC);
    }
    if (byteArrC) (*env)->DeleteLocalRef(env, byteArrC);
    jni_bridge_release_env(att);
    return JS_NewFloat64(ctx, (double)wrote);
}

/* ---- env.jni.getArrayElement(arrayHandle, index, callback) ---- */

static void* get_element_worker(void* arg) {
    WorkTask* task = (WorkTask*)arg;
    PendingResult r = {0};
    r.callback = task->callback;

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    jarray arr = (jarray)handle_get(task->obj_handle);
    int idx = task->args[0].i;
    if (!arr) {
        r.type = RESULT_ERROR;
        r.error = strdup("Invalid array handle");
    } else {
        /* Determine element type from the array's class name: e.g. "[I", "[J",
         * "[Ljava.lang.String;". Char at offset 1 is the element descriptor. */
        jclass arrCls = (*env)->GetObjectClass(env, arr);
        jclass clsCls = (*env)->FindClass(env, "java/lang/Class");
        jmethodID getName = (*env)->GetMethodID(env, clsCls, "getName",
            "()Ljava/lang/String;");
        jstring jn = (jstring)(*env)->CallObjectMethod(env, arrCls, getName);
        (*env)->DeleteLocalRef(env, clsCls);
        (*env)->DeleteLocalRef(env, arrCls);

        char et = 'L';
        if (jn) {
            const char* s = (*env)->GetStringUTFChars(env, jn, NULL);
            if (s && s[0] == '[') et = s[1] ? s[1] : 'L';
            if (s) (*env)->ReleaseStringUTFChars(env, jn, s);
            (*env)->DeleteLocalRef(env, jn);
        }

        switch (et) {
            case 'L': case '[': {
                jobject el = (*env)->GetObjectArrayElement(env,
                    (jobjectArray)arr, idx);
                char* err = get_exception(env);
                if (err) { r.type = RESULT_ERROR; r.error = err; }
                else r = make_result_from_return(env, 'L', "", el, task->callback);
                break;
            }
            case 'I': { jint v; (*env)->GetIntArrayRegion(env,(jintArray)arr,idx,1,&v);
                       r.type = RESULT_INT;    r.value.ival = v; break; }
            case 'J': { jlong v; (*env)->GetLongArrayRegion(env,(jlongArray)arr,idx,1,&v);
                       r.type = RESULT_DOUBLE; r.value.dval = (double)v; break; }
            case 'Z': { jboolean v; (*env)->GetBooleanArrayRegion(env,(jbooleanArray)arr,idx,1,&v);
                       r.type = RESULT_BOOL;   r.value.bval = v; break; }
            case 'F': { jfloat v; (*env)->GetFloatArrayRegion(env,(jfloatArray)arr,idx,1,&v);
                       r.type = RESULT_DOUBLE; r.value.dval = v; break; }
            case 'D': { jdouble v; (*env)->GetDoubleArrayRegion(env,(jdoubleArray)arr,idx,1,&v);
                       r.type = RESULT_DOUBLE; r.value.dval = v; break; }
            case 'B': { jbyte v; (*env)->GetByteArrayRegion(env,(jbyteArray)arr,idx,1,&v);
                       r.type = RESULT_INT;    r.value.ival = v; break; }
            case 'S': { jshort v; (*env)->GetShortArrayRegion(env,(jshortArray)arr,idx,1,&v);
                       r.type = RESULT_INT;    r.value.ival = v; break; }
            case 'C': { jchar v; (*env)->GetCharArrayRegion(env,(jcharArray)arr,idx,1,&v);
                       r.type = RESULT_INT;    r.value.ival = v; break; }
            default:  r.type = RESULT_VOID; break;
        }
        char* err = get_exception(env);
        if (err && r.type != RESULT_ERROR) {
            r.type = RESULT_ERROR; r.error = err;
        } else if (err) free(err);
    }

    (*g_vm)->DetachCurrentThread(g_vm);
    push_result(r);
    free_task(task);
    return NULL;
}

static JSValue js_jni_getArrayElement(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    if (argc < 3) return JS_UNDEFINED;
    int arr_h = (int)js_to_number(ctx, args[0]);
    int idx   = (int)js_to_number(ctx, args[1]);
    JsCb* cb = extract_callback(ctx, args, argc, 2);
    if (!cb) return JS_UNDEFINED;
    jscb_keep(ctx, cb, args[0]);

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->obj_handle = arr_h;
    task->arg_count = 1;
    task->args[0].type = SARG_INT;
    task->args[0].i = idx;
    task->callback = cb;

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, get_element_worker, task);
    pthread_attr_destroy(&attr);
    return JS_UNDEFINED;
}

/* ---- env.jni.createProxy(ifaceName, fn) → handle (sync) ----
 *
 * Returns a Java handle implementing ifaceName (or one of the abstract shims
 * in g_shims). Invocations of any of its methods on any Java thread enqueue
 * to the proxy queue and fire fn(methodName, argsArray) on the JS thread
 * during the next jni_bridge_pump (<16 ms).
 *
 * Object args become handles JS owns; JS must release() ones it doesn't
 * keep, otherwise the handle table fills up under a frame-rate listener.
 * Primitives are unboxed; Strings are auto-marshaled.
 */
/* Build a Java proxy/shim for `iface` (slash form) backed by JS `fn`. Runs on
 * the JS thread with an already-acquired `env`. On success returns a handle
 * (>=0), protects `fn`, and stores it in g_proxy_cb so the proxy-queue drain
 * can invoke it; the handle's proxy_id is set so handle_free releases the slot.
 * Returns -1 on failure (fn left unprotected). Shared by createProxy and
 * content.observe. */
static int create_proxy_handle(JNIEnv* env, const char* iface,
                               JSContext* ctx, JSValueConst fn) {
    int pid = -1;
    for (int i = 0; i < MAX_PROXIES; i++) {
        if (!g_proxy_cb[i]) { pid = i; break; }
    }
    if (pid < 0) { LOGE("createProxy: proxy table full"); return -1; }

    jclass handlerC = find_app_class(env, "com/vibe/os/JsProxyHandler");
    if (!handlerC) {
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        LOGE("createProxy: JsProxyHandler class not found "
             "(stock NativeActivity build?)");
        return -1;
    }
    jmethodID hctor = (*env)->GetMethodID(env, handlerC, "<init>", "(J)V");
    uint32_t gen = ++g_proxy_gen[pid];
    jobject handler = (*env)->NewObject(env, handlerC, hctor,
                                        (jlong)(((uint64_t)gen << 32) | (uint32_t)pid));

    const char* shim = NULL;
    for (int i = 0; i < g_shim_count; i++) {
        if (strcmp(g_shims[i].iface, iface) == 0) { shim = g_shims[i].shim; break; }
    }

    jobject proxy = NULL;
    if (shim) {
        jclass shimC = find_app_class(env, shim);
        if (shimC) {
            jmethodID sctor = (*env)->GetMethodID(env, shimC, "<init>",
                "(Lcom/vibe/os/JsProxyHandler;)V");
            if (sctor) proxy = (*env)->NewObject(env, shimC, sctor, handler);
            (*env)->DeleteLocalRef(env, shimC);
        }
    } else {
        jclass ifaceC = find_app_class(env, iface);
        if (ifaceC) {
            jclass proxyC = (*env)->FindClass(env,
                "java/lang/reflect/Proxy");
            jclass classC = (*env)->FindClass(env, "java/lang/Class");
            jmethodID npi = (*env)->GetStaticMethodID(env, proxyC,
                "newProxyInstance",
                "(Ljava/lang/ClassLoader;[Ljava/lang/Class;"
                "Ljava/lang/reflect/InvocationHandler;)Ljava/lang/Object;");
            jobjectArray ifaces = (*env)->NewObjectArray(env, 1, classC, ifaceC);
            if (npi) proxy = (*env)->CallStaticObjectMethod(env, proxyC, npi,
                g_classloader, ifaces, handler);
            (*env)->DeleteLocalRef(env, ifaces);
            (*env)->DeleteLocalRef(env, classC);
            (*env)->DeleteLocalRef(env, proxyC);
            (*env)->DeleteLocalRef(env, ifaceC);
        }
    }

    char* err = get_exception(env);
    if (err) { LOGE("createProxy: %s", err); free(err); }

    int handle = -1;
    if (proxy) {
        jobject gref = (*env)->NewGlobalRef(env, proxy);
        handle = handle_alloc_global(gref, HANDLE_OBJECT);
        if (handle < 0) (*env)->DeleteGlobalRef(env, gref);
        else { g_handles[handle].proxy_id = pid; handle_set_origin(handle, iface, "proxy"); }
        (*env)->DeleteLocalRef(env, proxy);
    }
    if (handler) (*env)->DeleteLocalRef(env, handler);
    (*env)->DeleteLocalRef(env, handlerC);

    if (handle < 0) return -1;
    JsCb* box = jscb_new(ctx, fn);       /* owns one reference to fn */
    if (!box) { handle_free(env, handle); return -1; }
    g_proxy_cb[pid] = box;
    return handle;
}

static JSValue js_jni_createProxy(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    (void)thisObject;
    if (argc < 2) return JS_NewInt32(ctx, -1);
    char* iface = js_to_cstring(ctx, args[0]);
    if (!iface) return JS_NewInt32(ctx, -1);
    for (char* p = iface; *p; p++) if (*p == '.') *p = '/';

    JSValueConst fn = args[1];
    if (!JS_IsObject(fn) || !JS_IsFunction(ctx, fn)) {
        free(iface); return JS_NewInt32(ctx, -1);
    }

    int att; JNIEnv* env = jni_bridge_get_env(&att);
    if (!env) { free(iface); return JS_NewInt32(ctx, -1); }

    int handle = create_proxy_handle(env, iface, ctx, fn);

    jni_bridge_release_env(att);
    free(iface);
    return JS_NewInt32(ctx, handle);
}

/* ---- Proxy invoke (called from any Java thread) ---- */

/* Marshal one boxed Java arg → ProxyArg. Unboxes Number/Boolean/String;
 * everything else becomes a global ref (handle assigned during drain). */
static void unbox_proxy_arg(JNIEnv* env, jobject a, ProxyArg* pa) {
    if (!a) { pa->kind = 0; return; }

    jclass strC = (*env)->FindClass(env, "java/lang/String");
    if (strC && (*env)->IsInstanceOf(env, a, strC)) {
        const char* u = (*env)->GetStringUTFChars(env, (jstring)a, NULL);
        pa->kind = 5; pa->s = strdup(u ? u : "");
        if (u) (*env)->ReleaseStringUTFChars(env, (jstring)a, u);
        (*env)->DeleteLocalRef(env, strC);
        return;
    }
    if (strC) (*env)->DeleteLocalRef(env, strC);

    jclass boolC = (*env)->FindClass(env, "java/lang/Boolean");
    if (boolC && (*env)->IsInstanceOf(env, a, boolC)) {
        jmethodID m = (*env)->GetMethodID(env, boolC, "booleanValue", "()Z");
        pa->kind = 4; pa->z = (*env)->CallBooleanMethod(env, a, m);
        (*env)->DeleteLocalRef(env, boolC);
        return;
    }
    if (boolC) (*env)->DeleteLocalRef(env, boolC);

    jclass numC = (*env)->FindClass(env, "java/lang/Number");
    if (numC && (*env)->IsInstanceOf(env, a, numC)) {
        jmethodID m = (*env)->GetMethodID(env, numC, "doubleValue", "()D");
        pa->kind = 3; pa->d = (*env)->CallDoubleMethod(env, a, m);
        (*env)->DeleteLocalRef(env, numC);
        return;
    }
    if (numC) (*env)->DeleteLocalRef(env, numC);

    /* Fallback: persist as global ref; drain turns it into a handle. */
    pa->kind = 6;
    pa->obj = (*env)->NewGlobalRef(env, a);
}

static void free_proxy_inv(JNIEnv* env, ProxyInvocation* inv) {
    free(inv->method);
    for (int i = 0; i < inv->arg_count; i++) {
        ProxyArg* pa = &inv->args[i];
        if (pa->kind == 5) { free(pa->s); pa->s = NULL; }
        else if (pa->kind == 6 && pa->obj) {
            if (env) (*env)->DeleteGlobalRef(env, pa->obj);
            pa->obj = NULL;
        }
    }
    inv->arg_count = 0;
}

static void JNICALL native_on_proxy_invoke(JNIEnv* env, jclass cls,
                                            jlong id, jstring method,
                                            jobjectArray args) {
    (void)cls;
    ProxyInvocation inv;
    memset(&inv, 0, sizeof(inv));
    inv.proxy_id = (int)(id & 0xffffffff);
    inv.proxy_gen = (uint32_t)((uint64_t)id >> 32);

    if (method) {
        const char* m = (*env)->GetStringUTFChars(env, method, NULL);
        inv.method = strdup(m ? m : "");
        if (m) (*env)->ReleaseStringUTFChars(env, method, m);
    } else {
        inv.method = strdup("");
    }

    int n = args ? (*env)->GetArrayLength(env, args) : 0;
    if (n > MAX_ARGS) n = MAX_ARGS;
    inv.arg_count = n;
    for (int i = 0; i < n; i++) {
        jobject a = (*env)->GetObjectArrayElement(env, args, i);
        unbox_proxy_arg(env, a, &inv.args[i]);
        if (a) (*env)->DeleteLocalRef(env, a);
    }

    pthread_mutex_lock(&g_mutex);
    if (g_proxy_q_count >= MAX_PROXY_INVOCATIONS) {
        pthread_mutex_unlock(&g_mutex);
        LOGE("proxy queue full (256), dropping %s", inv.method);
        free_proxy_inv(env, &inv);
        return;
    }
    g_proxy_q[g_proxy_q_tail] = inv;
    g_proxy_q_tail = (g_proxy_q_tail + 1) % MAX_PROXY_INVOCATIONS;
    g_proxy_q_count++;
    pthread_mutex_unlock(&g_mutex);
    android_wake_js();
}

static void register_proxy_natives(JNIEnv* env) {
    jclass cls = find_app_class(env, "com/vibe/os/JsProxyHandler");
    if (!cls) {
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        LOGI("JsProxyHandler not found, createProxy unavailable");
        return;
    }
    JNINativeMethod methods[] = {
        { "nativeOnProxyInvoke",
          "(JLjava/lang/String;[Ljava/lang/Object;)V",
          (void*)native_on_proxy_invoke }
    };
    if ((*env)->RegisterNatives(env, cls, methods, 1) < 0) {
        LOGE("RegisterNatives for JsProxyHandler failed");
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
    } else {
        LOGI("JsProxyHandler native callbacks registered (max %d proxies)",
             MAX_PROXIES);
    }
    (*env)->DeleteLocalRef(env, cls);
}

/* Drain the proxy queue and dispatch each invocation to JS. Called from
 * jni_bridge_pump. Returns the number of dispatched invocations so the
 * caller can set needs_render. */
static int drain_proxy_queue(void) {
    JSContext* ctx = g_ctx;
    if (!ctx) return 0;
    int dispatched = 0;
    int env_attached = 0;
    JNIEnv* env = NULL;

    for (;;) {
        /* A callback may have made the host drop this context
         * (jni_bridge_forget_js); leave the rest queued for the next one. */
        if (g_ctx != ctx) break;

        ProxyInvocation inv;
        pthread_mutex_lock(&g_mutex);
        if (g_proxy_q_count == 0) { pthread_mutex_unlock(&g_mutex); break; }
        inv = g_proxy_q[g_proxy_q_head];
        g_proxy_q_head = (g_proxy_q_head + 1) % MAX_PROXY_INVOCATIONS;
        g_proxy_q_count--;
        pthread_mutex_unlock(&g_mutex);

        JsCb* cb = (inv.proxy_id >= 0 && inv.proxy_id < MAX_PROXIES &&
                    inv.proxy_gen == g_proxy_gen[inv.proxy_id])
            ? g_proxy_cb[inv.proxy_id] : NULL;
        if (cb) {
            JSValue jsargs[MAX_ARGS];
            for (int i = 0; i < inv.arg_count; i++) {
                ProxyArg* pa = &inv.args[i];
                switch (pa->kind) {
                    case 0: jsargs[i] = JS_NULL; break;
                    case 1: jsargs[i] = JS_NewInt32(ctx, pa->i); break;
                    case 2: jsargs[i] = JS_NewFloat64(ctx, (double)pa->j); break;
                    case 3: jsargs[i] = JS_NewFloat64(ctx, pa->d); break;
                    case 4: jsargs[i] = JS_NewBool(ctx, pa->z); break;
                    case 5:
                        jsargs[i] = js_ok(ctx, JS_NewString(ctx, pa->s ? pa->s : ""));
                        break;
                    case 6: {
                        int h = handle_alloc_global(pa->obj, HANDLE_OBJECT);
                        if (h < 0) {
                            if (!env) env = jni_bridge_get_env(&env_attached);
                            if (env) (*env)->DeleteGlobalRef(env, pa->obj);
                        } else {
                            /* Unlabeled proxy args were most of a full table
                             * (242 of 256 "?"): name them for the histogram. */
                            handle_set_origin(h, inv.method, "arg");
                        }
                        jsargs[i] = JS_NewInt32(ctx, h);
                        pa->obj = NULL; /* ownership transferred to handle table */
                        break;
                    }
                    default: jsargs[i] = JS_NULL; break;
                }
            }
            JSValue arr = JS_NewArray(ctx);
            if (JS_IsException(arr)) {
                js_clear_exception(ctx);
                for (int i = 0; i < inv.arg_count; i++) JS_FreeValue(ctx, jsargs[i]);
                arr = JS_UNDEFINED;
            } else {
                /* JS_SetPropertyUint32 takes ownership of each element. */
                for (int i = 0; i < inv.arg_count; i++)
                    JS_SetPropertyUint32(ctx, arr, (uint32_t)i, jsargs[i]);
            }
            JSValue mval = js_ok(ctx, JS_NewString(ctx, inv.method ? inv.method : ""));
            char prefix[160];
            snprintf(prefix, sizeof prefix, "proxy %s callback exception",
                     inv.method ? inv.method : "?");
            JSValueConst cargs[2] = { mval, arr };
            if (js_call_cb(ctx, cb->fn, 2, cargs, prefix)) dispatched++;
            JS_FreeValue(ctx, mval);
            JS_FreeValue(ctx, arr);
            /* Strings/method freed below. Object grefs already transferred. */
            for (int i = 0; i < inv.arg_count; i++) {
                ProxyArg* pa = &inv.args[i];
                if (pa->kind == 5) { free(pa->s); pa->s = NULL; }
            }
            free(inv.method);
        } else {
            /* Callback was released (hot reload). Drop everything. */
            if (!env) env = jni_bridge_get_env(&env_attached);
            free_proxy_inv(env, &inv);
        }
    }
    if (env_attached && env) jni_bridge_release_env(env_attached);
    return dispatched;
}

/* ---- Public API ---- */

/* (g_ctx is declared near the top alongside the proxy registry so handle_free
 * can clear proxy_cb slots on release.) */

/* ---- IME callbacks (called from Java InputConnection) ----
 *
 * The Java VibeNativeActivity holds an invisible View whose InputConnection
 * forwards commit/backspace/key events here via RegisterNatives. We append
 * committed text into the current frame's InputState.text, or stash a
 * pending backspace count, and flag needs_render so the next tick draws.
 */

static InputState* g_ime_input = NULL;
static int* g_ime_needs_render = NULL;
static int g_keyboard_inset = 0;
static JNIScreenGeometry g_screen_geometry;
static pthread_mutex_t g_screen_geometry_mutex = PTHREAD_MUTEX_INITIALIZER;
/* Widgets express keyboard visibility as render-time state, so a focused
 * editor may call showKeyboard() every frame. Android Back dismisses the IME
 * without changing that widget state; issuing another show immediately makes
 * the keyboard appear impossible to close. Latch the first show until a real
 * canvas gesture explicitly commits another interaction. */
static int g_keyboard_show_latched = 0;
/* Soft-keyboard input arrives on the Java UI thread, outside the AInputQueue
 * callback that normally dispatches onInput(). Without this flag the committed
 * text only sets needs_render, so a widget that does its typing in onInput()
 * (the converted ones -- the agent screen, ask, pick) never sees the keystroke
 * and the field stays empty while the IME looks like it is working. The main
 * loop drains this and runs the same dispatch a hardware key would. */
static int g_ime_pulse = 0;
/* The IME wrote: pulse, and end the JS thread's idle sleep. */
static void ime_pulse(void) {
    __atomic_store_n(&g_ime_pulse, 1, __ATOMIC_RELEASE);
    android_wake_js();
}
static pthread_mutex_t g_input_mutex = PTHREAD_MUTEX_INITIALIZER;

void jni_bridge_set_input(InputState* input, int* needs_render) {
    pthread_mutex_lock(&g_input_mutex);
    g_ime_input = input;
    g_ime_needs_render = needs_render;
    pthread_mutex_unlock(&g_input_mutex);
}

void jni_bridge_lock_input(void) {
    pthread_mutex_lock(&g_input_mutex);
}

void jni_bridge_unlock_input(void) {
    pthread_mutex_unlock(&g_input_mutex);
}

static void ime_append_text(const char* s) {
    if (!g_ime_input || !s) return;
    size_t add = strlen(s);
    if (g_ime_input->text_len + add >= sizeof(g_ime_input->text)) {
        add = sizeof(g_ime_input->text) - 1 - g_ime_input->text_len;
    }
    if (add > 0) {
        memcpy(g_ime_input->text + g_ime_input->text_len, s, add);
        g_ime_input->text_len += add;
        g_ime_input->text[g_ime_input->text_len] = '\0';
    }
    if (g_ime_needs_render) *g_ime_needs_render = 1;
}

static void ime_append_raw_text(const char* s) {
    if (!g_ime_input || !s) return;
    size_t add = strlen(s);
    if (g_ime_input->raw_text_len + add >= sizeof(g_ime_input->raw_text)) {
        add = sizeof(g_ime_input->raw_text) - 1 - g_ime_input->raw_text_len;
    }
    if (add > 0) {
        memcpy(g_ime_input->raw_text + g_ime_input->raw_text_len, s, add);
        g_ime_input->raw_text_len += add;
        g_ime_input->raw_text[g_ime_input->raw_text_len] = '\0';
    }
    if (g_ime_needs_render) *g_ime_needs_render = 1;
}

static void JNICALL ime_on_commit(JNIEnv* env, jclass cls, jstring text) {
    (void)cls;
    if (!text) return;
    const char* utf = (*env)->GetStringUTFChars(env, text, NULL);
    if (utf) {
        pthread_mutex_lock(&g_input_mutex);
        ime_append_text(utf);
        ime_append_raw_text(utf);
        pthread_mutex_unlock(&g_input_mutex);
        /* Publish only after the input is complete. The main loop exchanges
         * this flag without taking g_input_mutex and may run immediately. */
        ime_pulse();
        (*env)->ReleaseStringUTFChars(env, text, utf);
    }
}

static void JNICALL ime_on_backspace(JNIEnv* env, jclass cls, jint count) {
    (void)env; (void)cls;
    pthread_mutex_lock(&g_input_mutex);
    if (!g_ime_input || count <= 0) {
        pthread_mutex_unlock(&g_input_mutex);
        return;
    }
    /* IME composition can emit several backspaces and commits before the next
     * render frame. Keep their order by appending terminal DEL bytes into the
     * same text stream as committed characters instead of collapsing them into
     * one frame-level Backspace key. */
    char del[64];
    int chunk = (int)sizeof(del) - 1;
    memset(del, 0x7f, sizeof(del));
    del[sizeof(del) - 1] = '\0';
    while (count > 0) {
        int n = count > chunk ? chunk : count;
        del[n] = '\0';
        ime_append_raw_text(del);
        del[n] = 0x7f;
        count -= n;
    }
    g_ime_input->key = "Backspace";
    g_ime_input->key_code = 67;  /* AKEYCODE_DEL */
    if (g_ime_needs_render) *g_ime_needs_render = 1;
    pthread_mutex_unlock(&g_input_mutex);
    ime_pulse();
}

static void JNICALL ime_on_key(JNIEnv* env, jclass cls, jint keycode) {
    (void)env; (void)cls;
    pthread_mutex_lock(&g_input_mutex);
    if (!g_ime_input) {
        pthread_mutex_unlock(&g_input_mutex);
        return;
    }
    const char* name = keycode_to_string(keycode);
    if (name) {
        g_ime_input->key = name;
        g_ime_input->key_code = keycode;
        if (g_ime_needs_render) *g_ime_needs_render = 1;
    }
    pthread_mutex_unlock(&g_input_mutex);
    if (name) ime_pulse();
}

static void JNICALL on_keyboard_inset(JNIEnv* env, jclass cls, jint inset) {
    (void)env; (void)cls;
    if (inset < 0) inset = 0;
    pthread_mutex_lock(&g_input_mutex);
    if (g_keyboard_inset == inset) {
        pthread_mutex_unlock(&g_input_mutex);
        return;
    }
    g_keyboard_inset = inset;
    if (g_ime_needs_render) *g_ime_needs_render = 1;
    pthread_mutex_unlock(&g_input_mutex);
}

static void JNICALL on_screen_geometry(JNIEnv* env, jclass cls,
        jint safe_left, jint safe_top, jint safe_right, jint safe_bottom,
        jint cutout_left, jint cutout_top, jint cutout_right, jint cutout_bottom,
        jint radius_top_left, jint radius_top_right,
        jint radius_bottom_right, jint radius_bottom_left) {
    (void)env; (void)cls;
    int values[12] = {
        safe_left, safe_top, safe_right, safe_bottom,
        cutout_left, cutout_top, cutout_right, cutout_bottom,
        radius_top_left, radius_top_right, radius_bottom_right, radius_bottom_left
    };
    for (int i = 0; i < 12; i++) {
        if (values[i] < 0) values[i] = 0;
    }

    JNIScreenGeometry next = {
        .safe_left = values[0],
        .safe_top = values[1],
        .safe_right = values[2],
        .safe_bottom = values[3],
        .cutout_left = values[4],
        .cutout_top = values[5],
        .cutout_right = values[6],
        .cutout_bottom = values[7],
        .radius_top_left = values[8],
        .radius_top_right = values[9],
        .radius_bottom_right = values[10],
        .radius_bottom_left = values[11],
    };

    pthread_mutex_lock(&g_screen_geometry_mutex);
    int changed = memcmp(&g_screen_geometry, &next, sizeof(next)) != 0;
    g_screen_geometry = next;
    pthread_mutex_unlock(&g_screen_geometry_mutex);

    pthread_mutex_lock(&g_input_mutex);
    if (changed && g_ime_needs_render) *g_ime_needs_render = 1;
    pthread_mutex_unlock(&g_input_mutex);

    if (changed) {
        LOGI("Screen geometry safe=%d,%d,%d,%d cutout=%d,%d,%d,%d radii=%d,%d,%d,%d",
             next.safe_left, next.safe_top, next.safe_right, next.safe_bottom,
             next.cutout_left, next.cutout_top, next.cutout_right, next.cutout_bottom,
             next.radius_top_left, next.radius_top_right,
             next.radius_bottom_right, next.radius_bottom_left);
    }
}

static void JNICALL on_hardware_key(JNIEnv* env, jclass cls, jint keycode,
        jint scancode, jint action, jint meta_state) {
    (void)env; (void)cls;
    pthread_mutex_lock(&g_input_mutex);
    if (!g_ime_input) {
        pthread_mutex_unlock(&g_input_mutex);
        return;
    }
    input_handle_key(g_ime_input, keycode, scancode, action, meta_state);
    /* Same pulse the IME commit path raises: without it the key only sets
     * needs_render, the render resets the input, and a widget that types in
     * onInput() never sees hardware keys while the soft keyboard is up. */
    ime_pulse();
    if (g_ime_needs_render) *g_ime_needs_render = 1;
    pthread_mutex_unlock(&g_input_mutex);
}

/* Implemented in host_android.c — re-reads the (new) launch intent and requests a render. */
extern void vibe_handle_new_intent(void);

static void JNICALL on_new_intent(JNIEnv* env, jclass cls) {
    (void)env; (void)cls;
    vibe_handle_new_intent();
}

/* Accessibility (docs/architecture.md, "Accessibility"). The generation is 0
 * while no service is on and changes each time one comes on, so the host
 * republishes its target list even when the list itself did not change. */
static int g_a11y_gen, g_a11y_next = 1;
extern void vibe_a11y_tap(int x, int y);
extern void android_request_repaint(void);

static void a11y_set(int on) {
    int gen = on ? __atomic_fetch_add(&g_a11y_next, 1, __ATOMIC_ACQ_REL) : 0;
    int was = __atomic_exchange_n(&g_a11y_gen, gen, __ATOMIC_ACQ_REL);
    if (!was == !gen) return;
    LOGI("Accessibility %s", on ? "on: publishing tap targets" : "off");
    if (on) android_request_repaint();
}

/* UI thread: an accessibility service came on or went off. */
static void JNICALL on_accessibility(JNIEnv* env, jclass cls, jboolean on) {
    (void)env; (void)cls;
    a11y_set(on ? 1 : 0);
}

/* UI thread: ACTION_CLICK on a target -> a tap at (x, y), framebuffer px. */
static void JNICALL on_accessibility_click(JNIEnv* env, jclass cls, jint x, jint y) {
    (void)env; (void)cls;
    vibe_a11y_tap(x, y);
}

int jni_bridge_a11y_generation(void) {
    return __atomic_load_n(&g_a11y_gen, __ATOMIC_ACQUIRE);
}

/* JS thread, when the list changed: hand it to VibeNativeActivity's
 * accessibility view. Ids and labels go as one UTF-8 byte[] ("id\0label\0"
 * per target): a JS label may hold emoji, which NewStringUTF (modified
 * UTF-8) rejects. rects = x, y, w, h per target, framebuffer px. */
void jni_bridge_a11y_publish(int fb_w, int fb_h, int n, const char* const* ids,
                             const char* const* labels, const int* rects) {
    if (!g_vm || !g_activity || n < 0) return;
    size_t bytes = 0;
    for (int i = 0; i < n; i++) bytes += strlen(ids[i]) + strlen(labels[i]) + 2;
    char* text = (char*)malloc(bytes ? bytes : 1);
    if (!text) return;
    size_t at = 0;
    for (int i = 0; i < n; i++) {
        size_t a = strlen(ids[i]) + 1, b = strlen(labels[i]) + 1;
        memcpy(text + at, ids[i], a); at += a;
        memcpy(text + at, labels[i], b); at += b;
    }
    int attached = 0;
    JNIEnv* env = jni_bridge_get_env(&attached);
    if (!env) { free(text); return; }
    jclass cls = (*env)->GetObjectClass(env, g_activity);
    jmethodID m = (*env)->GetMethodID(env, cls, "setAccessibilityTargets", "(II[B[I)V");
    if (m) {
        jbyteArray jtext = (*env)->NewByteArray(env, (jsize)at);
        jintArray jrects = (*env)->NewIntArray(env, n * 4);
        if (jtext && jrects) {
            (*env)->SetByteArrayRegion(env, jtext, 0, (jsize)at, (const jbyte*)text);
            (*env)->SetIntArrayRegion(env, jrects, 0, n * 4, (const jint*)rects);
            (*env)->CallVoidMethod(env, g_activity, m, fb_w, fb_h, jtext, jrects);
        }
        if (jtext) (*env)->DeleteLocalRef(env, jtext);
        if (jrects) (*env)->DeleteLocalRef(env, jrects);
    }
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }
    (*env)->DeleteLocalRef(env, cls);
    jni_bridge_release_env(attached);
    free(text);
}

/* Init: is a service on already? (The Java listener reports only changes.) */
static void a11y_read_state(JNIEnv* env) {
    jclass cls = (*env)->GetObjectClass(env, g_activity);
    jmethodID m = (*env)->GetMethodID(env, cls, "accessibilityActive", "()Z");
    int on = m ? (*env)->CallBooleanMethod(env, g_activity, m) : 0;
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); on = 0; }
    (*env)->DeleteLocalRef(env, cls);
    a11y_set(on);
}

/* VibeNativeActivity.onRequestPermissionsResult / onResume after the All
 * files access screen: the answer to jni_bridge_request_storage. */
void hab_storage_result(int granted);   /* host_android_boot.h (engine.h clashes with input.h) */
static void JNICALL on_storage_access(JNIEnv* env, jclass cls, jboolean granted) {
    (void)env; (void)cls;
    hab_storage_result(granted ? 1 : 0);
}

static void register_ime_natives(JNIEnv* env) {
    jclass cls = find_app_class(env, "com/vibe/os/VibeNativeActivity");
    if (!cls) {
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        LOGI("VibeNativeActivity not found, IME callbacks unavailable "
             "(running under stock NativeActivity)");
        return;
    }
    JNINativeMethod methods[] = {
        { "nativeOnImeCommit",    "(Ljava/lang/String;)V", (void*)ime_on_commit    },
        { "nativeOnImeBackspace", "(I)V",                  (void*)ime_on_backspace },
        { "nativeOnImeKey",       "(I)V",                  (void*)ime_on_key       },
        { "nativeOnKeyboardInset", "(I)V",                  (void*)on_keyboard_inset },
        { "nativeOnScreenGeometry", "(IIIIIIIIIIII)V",       (void*)on_screen_geometry },
        { "nativeOnHardwareKey",  "(IIII)V",               (void*)on_hardware_key  },
        { "nativeOnNewIntent",    "()V",                   (void*)on_new_intent    },
        { "nativeOnAccessibility", "(Z)V",                 (void*)on_accessibility },
        { "nativeOnAccessibilityClick", "(II)V",           (void*)on_accessibility_click },
        { "nativeOnStorageAccess", "(Z)V",                 (void*)on_storage_access },
    };
    if ((*env)->RegisterNatives(env, cls, methods,
            sizeof(methods) / sizeof(methods[0])) < 0) {
        LOGE("RegisterNatives for VibeNativeActivity failed");
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
    } else {
        LOGI("IME native callbacks registered");
    }
    (*env)->DeleteLocalRef(env, cls);
}

/* Returns 1 when the method existed on the activity and was invoked. */
static int call_activity_void(const char* method_name) {
    if (!g_vm || !g_activity) return 0;
    int attached = 0;
    JNIEnv* env = jni_bridge_get_env(&attached);
    if (!env) return 0;
    int called = 0;
    jclass cls = (*env)->GetObjectClass(env, g_activity);
    jmethodID m = (*env)->GetMethodID(env, cls, method_name, "()V");
    if (m) {
        called = 1;
        (*env)->CallVoidMethod(env, g_activity, m);
        if ((*env)->ExceptionCheck(env)) {
            (*env)->ExceptionDescribe(env);
            (*env)->ExceptionClear(env);
        }
    } else {
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        LOGI("%s not found on activity (likely stock NativeActivity)", method_name);
    }
    (*env)->DeleteLocalRef(env, cls);
    jni_bridge_release_env(attached);
    return called;
}

/* Returns 1 when either the String or the no-arg overload was invoked. */
static int call_activity_string(const char* method_name, const char* arg) {
    if (!g_vm || !g_activity) return 0;
    int attached = 0;
    JNIEnv* env = jni_bridge_get_env(&attached);
    if (!env) return 0;
    int called = 0;
    jclass cls = (*env)->GetObjectClass(env, g_activity);
    jmethodID m = (*env)->GetMethodID(env, cls, method_name, "(Ljava/lang/String;)V");
    if (m) {
        called = 1;
        jstring jarg = (*env)->NewStringUTF(env, arg ? arg : "");
        (*env)->CallVoidMethod(env, g_activity, m, jarg);
        (*env)->DeleteLocalRef(env, jarg);
        if ((*env)->ExceptionCheck(env)) {
            (*env)->ExceptionDescribe(env);
            (*env)->ExceptionClear(env);
        }
    } else {
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        LOGI("%s(String) not found on activity, falling back to no-arg", method_name);
        called = call_activity_void(method_name);
    }
    (*env)->DeleteLocalRef(env, cls);
    jni_bridge_release_env(attached);
    return called;
}

int jni_bridge_storage_access(void) {
    if (!g_vm || !g_activity) return -1;
    int attached = 0;
    JNIEnv* env = jni_bridge_get_env(&attached);
    if (!env) return -1;
    int r = -1;
    jclass cls = (*env)->GetObjectClass(env, g_activity);
    jmethodID m = (*env)->GetMethodID(env, cls, "hasStorageAccess", "()Z");
    if (m) r = (*env)->CallBooleanMethod(env, g_activity, m) ? 1 : 0;
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        r = -1;
    }
    (*env)->DeleteLocalRef(env, cls);
    jni_bridge_release_env(attached);
    return r;
}

int jni_bridge_request_storage(void) {
    return call_activity_void("requestStorageAccess");
}

/* JS thread, on change: the screen background (ABGR), for the window and
 * the web views (VibeNativeActivity.setScreenBackground). */
void jni_bridge_background(uint32_t abgr) {
    if (!g_vm || !g_activity) return;
    int attached = 0;
    JNIEnv* env = jni_bridge_get_env(&attached);
    if (!env) return;
    jclass cls = (*env)->GetObjectClass(env, g_activity);
    jmethodID m = (*env)->GetMethodID(env, cls, "setScreenBackground", "(I)V");
    if (m) (*env)->CallVoidMethod(env, g_activity, m, (jint)abgr);
    if ((*env)->ExceptionCheck(env)) {
        /* An older dex without the method: GetMethodID threw. */
        (*env)->ExceptionClear(env);
    }
    (*env)->DeleteLocalRef(env, cls);
    jni_bridge_release_env(attached);
}

/* JS thread, on change: dark status-bar icons over a light screen top. */
void jni_bridge_status_bar(int light) {
    if (!g_vm || !g_activity) return;
    int attached = 0;
    JNIEnv* env = jni_bridge_get_env(&attached);
    if (!env) return;
    jclass cls = (*env)->GetObjectClass(env, g_activity);
    jmethodID m = (*env)->GetMethodID(env, cls, "setStatusBarLight", "(Z)V");
    if (m) (*env)->CallVoidMethod(env, g_activity, m, (jboolean)(light ? 1 : 0));
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }
    (*env)->DeleteLocalRef(env, cls);
    jni_bridge_release_env(attached);
}

void jni_bridge_show_keyboard(const char* mode) {
    int was_latched = __atomic_exchange_n(&g_keyboard_show_latched, 1,
                                           __ATOMIC_ACQ_REL);
    if (was_latched) return;
    if (call_activity_string("showSoftInput", mode ? mode : "text")) return;
    /* Stock NativeActivity (loader APK): no Java of ours to call, but the NDK
     * can raise the IME directly. Text then arrives as ordinary key events
     * through AInputQueue, since there is no InputConnection to commit into. */
    if (g_native_activity) {
        ANativeActivity_showSoftInput(g_native_activity,
                                      ANATIVEACTIVITY_SHOW_SOFT_INPUT_IMPLICIT);
        LOGI("showSoftInput via ANativeActivity (mode=%s)", mode ? mode : "text");
    }
}

void jni_bridge_hide_keyboard(void) {
    __atomic_store_n(&g_keyboard_show_latched, 1, __ATOMIC_RELEASE);
    if (call_activity_void("hideSoftInput")) return;
    if (g_native_activity) {
        ANativeActivity_hideSoftInput(g_native_activity,
                                      ANATIVEACTIVITY_HIDE_SOFT_INPUT_NOT_ALWAYS);
    }
}

void jni_bridge_rearm_keyboard(void) {
    __atomic_store_n(&g_keyboard_show_latched, 0, __ATOMIC_RELEASE);
}

int jni_bridge_take_ime_pulse(void) {
    return __atomic_exchange_n(&g_ime_pulse, 0, __ATOMIC_ACQ_REL);
}

int jni_bridge_keyboard_inset(void) { return g_keyboard_inset; }

/* Does this device have physical keys to type with? The Minimal Phone reports
 * QWERTY; an ordinary touch phone reports NOKEYS and needs the IME raised for
 * any text field. Read live from the config so an attached/detached external
 * keyboard is picked up. */
/* PackageInfo of this APK, read once in jni_bridge_init (release.sh sets
 * versionName = git describe, versionCode = commit count). */
static char g_version_name[96];
static long long g_version_code;

static void read_app_version(JNIEnv* env) {
    jclass cls = (*env)->GetObjectClass(env, g_activity);
    jmethodID getPm = (*env)->GetMethodID(env, cls, "getPackageManager",
        "()Landroid/content/pm/PackageManager;");
    jmethodID getName = (*env)->GetMethodID(env, cls, "getPackageName", "()Ljava/lang/String;");
    jobject pm = getPm ? (*env)->CallObjectMethod(env, g_activity, getPm) : NULL;
    jobject pkg = getName ? (*env)->CallObjectMethod(env, g_activity, getName) : NULL;
    jobject info = NULL;
    if (pm && pkg) {
        jclass pmc = (*env)->GetObjectClass(env, pm);
        jmethodID getInfo = (*env)->GetMethodID(env, pmc, "getPackageInfo",
            "(Ljava/lang/String;I)Landroid/content/pm/PackageInfo;");
        if (getInfo) info = (*env)->CallObjectMethod(env, pm, getInfo, pkg, 0);
        (*env)->DeleteLocalRef(env, pmc);
    }
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); info = NULL; }
    if (info) {
        jclass ic = (*env)->GetObjectClass(env, info);
        jfieldID nameF = (*env)->GetFieldID(env, ic, "versionName", "Ljava/lang/String;");
        jmethodID codeM = (*env)->GetMethodID(env, ic, "getLongVersionCode", "()J");
        jstring name = nameF ? (jstring)(*env)->GetObjectField(env, info, nameF) : NULL;
        if (name) {
            const char* c = (*env)->GetStringUTFChars(env, name, NULL);
            if (c) {
                snprintf(g_version_name, sizeof(g_version_name), "%s", c);
                (*env)->ReleaseStringUTFChars(env, name, c);
            }
            (*env)->DeleteLocalRef(env, name);
        }
        if (codeM) g_version_code = (*env)->CallLongMethod(env, info, codeM);
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        (*env)->DeleteLocalRef(env, ic);
        (*env)->DeleteLocalRef(env, info);
    }
    if (pm) (*env)->DeleteLocalRef(env, pm);
    if (pkg) (*env)->DeleteLocalRef(env, pkg);
    (*env)->DeleteLocalRef(env, cls);
    LOGI("App version %s (%lld)", g_version_name[0] ? g_version_name : "?", g_version_code);
}

const char* jni_bridge_app_version(long long* code) {
    if (code) *code = g_version_code;
    return g_version_name;
}

int jni_bridge_has_hardware_keyboard(void) {
    if (!g_app || !g_app->config) return 1;   /* unknown: assume the MP */
    return AConfiguration_getKeyboard(g_app->config) == ACONFIGURATION_KEYBOARD_QWERTY;
}

void jni_bridge_screen_geometry(JNIScreenGeometry* out) {
    if (!out) return;
    /* Separate from g_input_mutex: build_env calls this while render already
     * holds the input lock, while WindowInsets arrives on Android's UI thread. */
    pthread_mutex_lock(&g_screen_geometry_mutex);
    *out = g_screen_geometry;
    pthread_mutex_unlock(&g_screen_geometry_mutex);
}

/* The geometry above is static in this .so, so a loader .so swap starts from
 * zero, and Java only reports insets when they change: without this the new
 * .so draws under the status bar until something rotates or resizes. Ask the
 * activity to recompute from the window's current insets (null on a cold
 * start before the window is attached; the insets listener covers that). */
static void replay_screen_geometry(JNIEnv* env) {
    jclass cls = (*env)->GetObjectClass(env, g_activity);
    jmethodID getWindow = (*env)->GetMethodID(env, cls, "getWindow", "()Landroid/view/Window;");
    jmethodID update = (*env)->GetMethodID(env, cls, "updateScreenGeometry",
        "(Landroid/view/WindowInsets;)V");
    if (!getWindow || !update) {
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        (*env)->DeleteLocalRef(env, cls);
        return;
    }
    jobject win = (*env)->CallObjectMethod(env, g_activity, getWindow);
    jobject decor = NULL, insets = NULL;
    if (win && !(*env)->ExceptionCheck(env)) {
        jclass wc = (*env)->GetObjectClass(env, win);
        jmethodID getDecor = (*env)->GetMethodID(env, wc, "peekDecorView", "()Landroid/view/View;");
        if (getDecor) decor = (*env)->CallObjectMethod(env, win, getDecor);
        (*env)->DeleteLocalRef(env, wc);
    }
    if (decor && !(*env)->ExceptionCheck(env)) {
        jclass vc = (*env)->GetObjectClass(env, decor);
        jmethodID getInsets = (*env)->GetMethodID(env, vc, "getRootWindowInsets",
            "()Landroid/view/WindowInsets;");
        if (getInsets) insets = (*env)->CallObjectMethod(env, decor, getInsets);
        (*env)->DeleteLocalRef(env, vc);
    }
    if (insets && !(*env)->ExceptionCheck(env)) {
        (*env)->CallVoidMethod(env, g_activity, update, insets);
        LOGI("Screen geometry replayed from current window insets");
    }
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }
    if (insets) (*env)->DeleteLocalRef(env, insets);
    if (decor) (*env)->DeleteLocalRef(env, decor);
    if (win) (*env)->DeleteLocalRef(env, win);
    (*env)->DeleteLocalRef(env, cls);
}

void jni_bridge_init(struct android_app* app) {
    if (!app || !app->activity) return;

    __atomic_store_n(&g_keyboard_show_latched, 0, __ATOMIC_RELEASE);
    pthread_mutex_lock(&g_screen_geometry_mutex);
    memset(&g_screen_geometry, 0, sizeof(g_screen_geometry));
    pthread_mutex_unlock(&g_screen_geometry_mutex);
    g_vm = app->activity->vm;
    g_native_activity = app->activity;
    g_app = app;
    memset(g_handles, 0, sizeof(g_handles));
    g_pending_count = 0;
    g_pending_cap = 0;
    g_pending = NULL;

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
    g_activity = (*env)->NewGlobalRef(env, app->activity->clazz);

    /* Cache the Activity's ClassLoader so worker threads can find app classes */
    jclass activity_class = (*env)->GetObjectClass(env, g_activity);
    jmethodID getClassLoader = (*env)->GetMethodID(env, activity_class,
        "getClassLoader", "()Ljava/lang/ClassLoader;");
    jobject cl = (*env)->CallObjectMethod(env, g_activity, getClassLoader);
    (*env)->DeleteLocalRef(env, activity_class);
    if (cl) {
        g_classloader = (*env)->NewGlobalRef(env, cl);
        (*env)->DeleteLocalRef(env, cl);
        jclass cl_class = (*env)->FindClass(env, "java/lang/ClassLoader");
        g_loadClass = (*env)->GetMethodID(env, cl_class, "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;");
        (*env)->DeleteLocalRef(env, cl_class);
        LOGI("ClassLoader cached for app class loading");
    }

    register_ime_natives(env);
    register_proxy_natives(env);
    replay_screen_geometry(env);
    read_app_version(env);
    a11y_read_state(env);

    for (int i = 0; i < JNI_BRIDGE_MAX_HANDLES; i++) g_handles[i].proxy_id = -1;

    LOGI("JNI bridge initialized (async, max %d handles)", JNI_BRIDGE_MAX_HANDLES);
}

/* Release every JSValue the bridge holds against the registered context and
 * detach from it, leaving all Java-side state (handles, workers, observers)
 * alone. The host calls this right before JS_FreeContext (hot reload of
 * _stdlib.js or a widget); jni_bridge_register(newctx, env) then re-attaches.
 *
 *  - async callbacks (queued/in-flight tasks + pending results): their JSValue
 *    is freed and the box is unregistered; the box itself stays owned by its
 *    task/result and is freed when the pump drops the (now dead) result.
 *  - proxy callbacks: freed with their box. Handles that backed a proxy keep
 *    their Java object but lose the proxy_id link, so releasing a stale
 *    handle later can never free a callback the next context registered in
 *    the same slot.
 *  - queued proxy invocations are dropped (strings + global refs freed). */
void jni_bridge_forget_js(void) {
    JSContext* ctx = g_ctx;
    if (!ctx) return;

    for (int i = 0; i < g_live_cb_count; i++)
        jscb_release_values(ctx, g_live_cbs[i]);
    g_live_cb_count = 0;

    for (int i = 0; i < MAX_PROXIES; i++) {
        if (g_proxy_cb[i]) {
            JS_FreeValue(ctx, g_proxy_cb[i]->fn);
            free(g_proxy_cb[i]);
            g_proxy_cb[i] = NULL;
        }
    }
    for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) g_handles[i].proxy_id = -1;

    int att = 0;
    JNIEnv* env = jni_bridge_get_env(&att);
    pthread_mutex_lock(&g_mutex);
    while (g_proxy_q_count > 0) {
        ProxyInvocation* inv = &g_proxy_q[g_proxy_q_head];
        free_proxy_inv(env, inv);
        g_proxy_q_head = (g_proxy_q_head + 1) % MAX_PROXY_INVOCATIONS;
        g_proxy_q_count--;
    }
    pthread_mutex_unlock(&g_mutex);
    if (env) jni_bridge_release_env(att);

    g_ctx = NULL;
    LOGI("JNI bridge: released JS references for context swap");
}

void jni_bridge_destroy(void) {
    if (!g_vm) return;

    stop_workers();

    /* Free every JSValue still held against a live context (pending results,
     * proxies). After this, callback boxes only carry dead values. */
    if (g_ctx) jni_bridge_forget_js();

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    /* Free pending results */
    pthread_mutex_lock(&g_mutex);
    for (int i = 0; i < g_pending_count; i++) {
        free(g_pending[i].error);
        if (g_pending[i].type == RESULT_STRING) free(g_pending[i].value.sval);
        free(g_pending[i].callback);   /* box only; its JSValue is gone */
    }
    free(g_pending);
    g_pending = NULL;
    g_pending_count = 0;
    g_pending_cap = 0;

    /* Drain any queued proxy invocations (release grefs + strings). */
    while (g_proxy_q_count > 0) {
        ProxyInvocation* inv = &g_proxy_q[g_proxy_q_head];
        free_proxy_inv(env, inv);
        g_proxy_q_head = (g_proxy_q_head + 1) % MAX_PROXY_INVOCATIONS;
        g_proxy_q_count--;
    }
    pthread_mutex_unlock(&g_mutex);

    /* Release JS proxy callback boxes. forget_js above already freed them
     * when a context was registered; anything left belongs to no context.
     * Java-side handles are freed by the loop below; widgets that re-open
     * after hot reload get fresh proxies. */
    for (int i = 0; i < MAX_PROXIES; i++) {
        free(g_proxy_cb[i]);
        g_proxy_cb[i] = NULL;
    }

    for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) {
        handle_free(env, i);
    }

    if (g_activity) {
        (*env)->DeleteGlobalRef(env, g_activity);
        g_activity = NULL;
        g_activity_handle = 0;   /* stale slot; getActivity() re-allocates + re-caches */
    }

    g_live_cb_count = 0;
    g_ctx = NULL;
    g_vm = NULL;
    g_native_activity = NULL;
    g_app = NULL;
    LOGI("JNI bridge destroyed");
}

int jni_bridge_pump(void) {
    if (!g_ctx) return 0;

    /* Reclaim JS-GC'd handle slots. Finalizers only park slot indices; free
     * them here with a real JNIEnv. When the table runs low, force a cycle
     * collection first so a burst of forgotten handles gets swept before the
     * next alloc fails. */
    if (g_vm) {
        JNIEnv* genv;
        int gattached = 0;
        if ((*g_vm)->GetEnv(g_vm, (void**)&genv, JNI_VERSION_1_6) != JNI_OK) {
            (*g_vm)->AttachCurrentThread(g_vm, &genv, NULL);
            gattached = 1;
        }
        int used = 0;
        for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++)
            if (g_handles[i].type != HANDLE_NONE) used++;
        if (used > (JNI_BRIDGE_MAX_HANDLES * 3) / 4) JS_RunGC(JS_GetRuntime(g_ctx));
        handle_gc_drain(genv);
        if (gattached) (*g_vm)->DetachCurrentThread(g_vm);
    }

    int proxy_dispatched = drain_proxy_queue();

    /* Swap the whole queue out under the lock so workers can keep enqueueing
     * (into a fresh buffer) while we dispatch this batch. */
    pthread_mutex_lock(&g_mutex);
    PendingResult* batch = g_pending;
    int count = g_pending_count;
    g_pending = NULL;
    g_pending_count = 0;
    g_pending_cap = 0;
    pthread_mutex_unlock(&g_mutex);

    JSContext* ctx = g_ctx;
    int repaint = 0;

    for (int i = 0; i < count; i++) {
        PendingResult* r = &batch[i];
        /* A callback whose JSValue was released (jni_bridge_forget_js) or
         * belongs to a context torn down by a full reload is dead: neither
         * call nor free its value, just free the box and the payload. */
        if (r->callback && !live_cb_take(r->callback)) {
            free(r->callback);
            r->callback = NULL;
        }
        if (!r->callback) {
            free(r->error);
            if (r->type == RESULT_STRING) free(r->value.sval);
            if (r->type == RESULT_ROWS) {
                free_rows(r->value.rows.rows, r->value.rows.row_count,
                          r->value.rows.col_count);
            }
            continue;
        }

        JSValue err_val = JS_NULL;
        JSValue result_val = JS_UNDEFINED;

        if (r->error) {
            err_val = js_ok(ctx, JS_NewString(ctx, r->error));
            free(r->error);
        } else {
            switch (r->type) {
                case RESULT_HANDLE:
                    result_val = r->pin ? JS_NewInt32(ctx, r->value.handle)
                                        : handle_to_js(ctx, r->value.handle);
                    break;
                case RESULT_INT:
                    result_val = JS_NewInt32(ctx, r->value.ival);
                    break;
                case RESULT_DOUBLE:
                    result_val = JS_NewFloat64(ctx, r->value.dval);
                    break;
                case RESULT_BOOL:
                    result_val = JS_NewBool(ctx, r->value.bval);
                    break;
                case RESULT_STRING: {
                    result_val = js_ok(ctx, JS_NewString(ctx,
                        r->value.sval ? r->value.sval : ""));
                    free(r->value.sval);
                    break;
                }
                case RESULT_VOID:
                    result_val = JS_UNDEFINED;
                    break;
                case RESULT_ROWS: {
                    char*** rs = r->value.rows.rows;
                    int rc = r->value.rows.row_count;
                    int cc = r->value.rows.col_count;
                    JSValue out = js_ok(ctx, JS_NewArray(ctx));
                    for (int ri = 0; ri < rc && JS_IsObject(out); ri++) {
                        int n = cc < 64 ? cc : 64;
                        JSValue row = js_ok(ctx, JS_NewArray(ctx));
                        if (!JS_IsObject(row)) break;
                        for (int c = 0; c < n; c++) {
                            JSValue cell;
                            if (rs[ri] && rs[ri][c]) {
                                cell = js_ok(ctx, JS_NewString(ctx, rs[ri][c]));
                            } else {
                                cell = JS_NULL;
                            }
                            JS_SetPropertyUint32(ctx, row, (uint32_t)c, cell);
                        }
                        JS_SetPropertyUint32(ctx, out, (uint32_t)ri, row);
                    }
                    result_val = out;
                    free_rows(rs, rc, cc);
                    break;
                }
                case RESULT_ERROR:
                    break; /* handled above */
            }
        }

        JSValueConst call_args[2] = { err_val, result_val };
        if (js_call_cb(ctx, r->callback->fn, 2, call_args, "JNI callback error")) repaint++;
        JS_FreeValue(ctx, err_val);
        JS_FreeValue(ctx, result_val);

        jscb_release_values(ctx, r->callback);   /* fn + kept wrappers */
        free(r->callback);
    }

    free(batch);
    return repaint + proxy_dispatched;
}

/* ---- Sync C helpers for the host ---- */

JNIEnv* jni_bridge_get_env(int* was_attached) {
    JNIEnv* env = NULL;
    *was_attached = 0;
    if (!g_vm) return NULL;
    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        *was_attached = 1;
    }
    return env;
}

void jni_bridge_release_env(int was_attached) {
    if (was_attached && g_vm) (*g_vm)->DetachCurrentThread(g_vm);
}

jobject jni_bridge_get_activity(void) {
    return g_activity;
}

/* ---- env.jni.content.query — single-call ContentResolver wrapper ----
 *
 * Collapses (getContentResolver -> Uri.parse -> newArray * 2 -> resolver.query
 * -> moveToNext loop -> getString * cols -> close -> release * N) into ONE
 * worker dispatch. For a 200-row × 6-column SMS query that means 1 round-trip
 * instead of ~1200, and the JS caller can `.then(rows => ...)` directly.
 *
 * JS:
 *   env.jni.content.query(uri, columns, selection, selectionArgs, sort, cb)
 *     uri            — string ('content://sms') OR
 *                      {cls, field} for static URI fields like
 *                      ContactsContract.CommonDataKinds.Phone.CONTENT_URI
 *     columns        — array of column names (required, non-empty)
 *     selection      — SQL WHERE clause string or null
 *     selectionArgs  — array of strings for ? bind params, or null
 *     sort           — ORDER BY string or null
 *     cb(err, rows)  — rows is an array of arrays of strings
 */

typedef struct {
    char* uri_str;       /* set if URI passed as string */
    char* uri_cls;       /* set if URI passed as {cls, field} */
    char* uri_field;
    char** columns;
    int n_columns;
    char* selection;
    char** sel_args;
    int n_sel_args;
    char* sort_order;
    JsCb* callback;
} ContentQueryTask;

static void content_query_task_free(ContentQueryTask* t) {
    if (!t) return;
    free(t->uri_str);
    free(t->uri_cls);
    free(t->uri_field);
    if (t->columns) {
        for (int i = 0; i < t->n_columns; i++) free(t->columns[i]);
        free(t->columns);
    }
    free(t->selection);
    if (t->sel_args) {
        for (int i = 0; i < t->n_sel_args; i++) free(t->sel_args[i]);
        free(t->sel_args);
    }
    free(t->sort_order);
    free(t);
}

static jobjectArray build_string_array_local(JNIEnv* env, char** strs, int n) {
    jclass sclass = (*env)->FindClass(env, "java/lang/String");
    if (!sclass) return NULL;
    jobjectArray arr = (*env)->NewObjectArray(env, n, sclass, NULL);
    for (int i = 0; i < n && arr; i++) {
        jstring s = strs[i] ? (*env)->NewStringUTF(env, strs[i]) : NULL;
        (*env)->SetObjectArrayElement(env, arr, i, s);
        if (s) (*env)->DeleteLocalRef(env, s);
    }
    (*env)->DeleteLocalRef(env, sclass);
    return arr;
}

static void* content_query_worker(void* arg) {
    ContentQueryTask* task = (ContentQueryTask*)arg;
    PendingResult r = {0};
    r.callback = task->callback;
    r.type = RESULT_ERROR;

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    jobject uriObj = NULL, resolver = NULL, cursor = NULL;
    jobjectArray projection = NULL, selArgs = NULL;
    jstring jsel = NULL, jsort = NULL;
    jclass uriCls = NULL, resolverCls = NULL, cursorCls = NULL;
    char*** rows = NULL;
    int row_count = 0, row_cap = 0;
    int col_count = task->n_columns;

    /* 1. ContentResolver from activity */
    jclass actCls = (*env)->GetObjectClass(env, g_activity);
    jmethodID getCR = (*env)->GetMethodID(env, actCls,
        "getContentResolver", "()Landroid/content/ContentResolver;");
    (*env)->DeleteLocalRef(env, actCls);
    if (!getCR) {
        (*env)->ExceptionClear(env);
        r.error = strdup("getContentResolver method missing");
        goto out;
    }
    resolver = (*env)->CallObjectMethod(env, g_activity, getCR);
    {
        char* err = get_exception(env);
        if (err) { r.error = err; goto out; }
    }
    if (!resolver) { r.error = strdup("ContentResolver is null"); goto out; }

    /* 2. URI — either parse a string or read a static field */
    if (task->uri_str) {
        uriCls = find_app_class(env, "android/net/Uri");
        if (!uriCls) { (*env)->ExceptionClear(env);
                       r.error = strdup("android.net.Uri not found");
                       goto out; }
        jmethodID parse = (*env)->GetStaticMethodID(env, uriCls,
            "parse", "(Ljava/lang/String;)Landroid/net/Uri;");
        if (!parse) { (*env)->ExceptionClear(env);
                      r.error = strdup("Uri.parse not found"); goto out; }
        jstring js = (*env)->NewStringUTF(env, task->uri_str);
        uriObj = (*env)->CallStaticObjectMethod(env, uriCls, parse, js);
        (*env)->DeleteLocalRef(env, js);
        char* err = get_exception(env);
        if (err) { r.error = err; goto out; }
    } else if (task->uri_cls && task->uri_field) {
        jclass uc = find_app_class(env, task->uri_cls);
        if (!uc) { (*env)->ExceptionClear(env);
                   r.error = strdup("URI class not found"); goto out; }
        jfieldID fid = (*env)->GetStaticFieldID(env, uc, task->uri_field,
            "Landroid/net/Uri;");
        if (!fid) { (*env)->ExceptionClear(env);
                    (*env)->DeleteLocalRef(env, uc);
                    r.error = strdup("URI field not found"); goto out; }
        uriObj = (*env)->GetStaticObjectField(env, uc, fid);
        (*env)->DeleteLocalRef(env, uc);
    } else {
        r.error = strdup("no URI provided");
        goto out;
    }
    if (!uriObj) { r.error = strdup("URI resolves to null"); goto out; }

    /* 3. String[] projection (required for typed cursor reads below) */
    projection = build_string_array_local(env, task->columns, task->n_columns);
    if (!projection) { (*env)->ExceptionClear(env);
                       r.error = strdup("projection alloc failed"); goto out; }

    /* 4. String[] selection args (optional) */
    if (task->sel_args && task->n_sel_args > 0) {
        selArgs = build_string_array_local(env, task->sel_args,
                                           task->n_sel_args);
        if (!selArgs) { (*env)->ExceptionClear(env);
                        r.error = strdup("selArgs alloc failed");
                        goto out; }
    }

    if (task->selection)  jsel  = (*env)->NewStringUTF(env, task->selection);
    if (task->sort_order) jsort = (*env)->NewStringUTF(env, task->sort_order);

    /* 5. resolver.query(...) */
    resolverCls = (*env)->GetObjectClass(env, resolver);
    jmethodID queryM = (*env)->GetMethodID(env, resolverCls, "query",
        "(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;"
        "[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;");
    if (!queryM) { (*env)->ExceptionClear(env);
                   r.error = strdup("ContentResolver.query not found");
                   goto out; }

    cursor = (*env)->CallObjectMethod(env, resolver, queryM,
        uriObj, projection, jsel, selArgs, jsort);
    {
        char* err = get_exception(env);
        if (err) { r.error = err; goto out; }
    }
    if (!cursor) {
        /* Some providers return null on permission denial. */
        r.error = strdup("query returned null cursor (permission?)");
        goto out;
    }

    /* 6. Iterate. All columns read as String via Cursor.getString(i). */
    cursorCls = (*env)->GetObjectClass(env, cursor);
    jmethodID mNext = (*env)->GetMethodID(env, cursorCls, "moveToNext", "()Z");
    jmethodID mGetS = (*env)->GetMethodID(env, cursorCls, "getString",
                                          "(I)Ljava/lang/String;");
    jmethodID mClose = (*env)->GetMethodID(env, cursorCls, "close", "()V");
    if (!mNext || !mGetS || !mClose) {
        (*env)->ExceptionClear(env);
        r.error = strdup("Cursor methods missing");
        goto out;
    }

    while (1) {
        jboolean has = (*env)->CallBooleanMethod(env, cursor, mNext);
        if (!has) break;
        if (row_count >= 5000) { LOGI("content.query: row cap hit"); break; }
        if (row_count >= row_cap) {
            int new_cap = row_cap ? row_cap * 2 : 64;
            char*** nr = realloc(rows, new_cap * sizeof(char**));
            if (!nr) { r.error = strdup("rows OOM"); goto out; }
            rows = nr;
            row_cap = new_cap;
        }
        char** row = calloc(col_count, sizeof(char*));
        for (int c = 0; c < col_count; c++) {
            jstring cell = (jstring)(*env)->CallObjectMethod(env, cursor,
                                                             mGetS, c);
            if (cell) {
                const char* s = (*env)->GetStringUTFChars(env, cell, NULL);
                if (s) {
                    row[c] = strdup(s);
                    (*env)->ReleaseStringUTFChars(env, cell, s);
                }
                (*env)->DeleteLocalRef(env, cell);
            }
        }
        rows[row_count++] = row;
    }

    (*env)->CallVoidMethod(env, cursor, mClose);
    if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);

    r.type = RESULT_ROWS;
    r.value.rows.rows = rows;
    r.value.rows.row_count = row_count;
    r.value.rows.col_count = col_count;
    rows = NULL; /* ownership transferred */

out:
    if (rows) free_rows(rows, row_count, col_count);
    if (cursorCls)  (*env)->DeleteLocalRef(env, cursorCls);
    if (cursor)     (*env)->DeleteLocalRef(env, cursor);
    if (resolverCls)(*env)->DeleteLocalRef(env, resolverCls);
    if (resolver)   (*env)->DeleteLocalRef(env, resolver);
    if (jsort)      (*env)->DeleteLocalRef(env, jsort);
    if (jsel)       (*env)->DeleteLocalRef(env, jsel);
    if (selArgs)    (*env)->DeleteLocalRef(env, selArgs);
    if (projection) (*env)->DeleteLocalRef(env, projection);
    if (uriObj)     (*env)->DeleteLocalRef(env, uriObj);
    if (uriCls)     (*env)->DeleteLocalRef(env, uriCls);

    (*g_vm)->DetachCurrentThread(g_vm);
    push_result(r);
    content_query_task_free(task);
    return NULL;
}

/* Pull a string array off args[idx] into a fresh char**.
 * Returns NULL if args[idx] isn't an array; *out_count set to 0 then. */
static char** js_array_to_cstrings(JSContext* ctx, JSValueConst v,
                                   int max, int* out_count) {
    *out_count = 0;
    if (!JS_IsObject(v)) return NULL;
    JSValue lv = js_get_prop(ctx, v, "length");
    int n = (int)js_to_number(ctx, lv);
    JS_FreeValue(ctx, lv);
    if (n < 0) n = 0;
    if (n > max) n = max;
    if (n == 0) return NULL;
    char** out = calloc(n, sizeof(char*));
    for (int i = 0; i < n; i++) {
        JSValue e = js_get_index(ctx, v, (uint32_t)i);
        out[i] = JS_IsString(e) ? js_to_cstring(ctx, e) : NULL;
        JS_FreeValue(ctx, e);
    }
    *out_count = n;
    return out;
}

static JSValue js_jni_content_query(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    (void)thisObject;
    if (argc < 6) return JS_UNDEFINED;

    ContentQueryTask* task = calloc(1, sizeof(ContentQueryTask));

    /* arg 0: uri — string or {cls, field} */
    if (JS_IsString(args[0])) {
        task->uri_str = js_to_cstring(ctx, args[0]);
    } else if (JS_IsObject(args[0])) {
        JSValue cv = js_get_prop(ctx, args[0], "cls");
        JSValue fv = js_get_prop(ctx, args[0], "field");
        task->uri_cls = JS_IsString(cv)
                        ? js_to_cstring(ctx, cv) : NULL;
        task->uri_field = JS_IsString(fv)
                          ? js_to_cstring(ctx, fv) : NULL;
        JS_FreeValue(ctx, cv);
        JS_FreeValue(ctx, fv);
        if (task->uri_cls) {
            for (char* p = task->uri_cls; *p; p++)
                if (*p == '.') *p = '/';
        }
    }
    if (!task->uri_str && !(task->uri_cls && task->uri_field)) {
        content_query_task_free(task);
        return JS_UNDEFINED;
    }

    /* arg 1: columns (required) */
    task->columns = js_array_to_cstrings(ctx, args[1], 64, &task->n_columns);
    if (task->n_columns == 0) {
        content_query_task_free(task);
        return JS_UNDEFINED;
    }

    /* arg 2: selection (string or null) */
    if (JS_IsString(args[2])) {
        task->selection = js_to_cstring(ctx, args[2]);
    }

    /* arg 3: selectionArgs (array or null) */
    task->sel_args = js_array_to_cstrings(ctx, args[3], 32, &task->n_sel_args);

    /* arg 4: sortOrder (string or null) */
    if (JS_IsString(args[4])) {
        task->sort_order = js_to_cstring(ctx, args[4]);
    }

    /* arg 5: callback */
    JsCb* cb = extract_callback(ctx, args, argc, 5);
    if (!cb) {
        content_query_task_free(task);
        return JS_UNDEFINED;
    }
    task->callback = cb;

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, content_query_worker, task);
    pthread_attr_destroy(&attr);
    return JS_UNDEFINED;
}

/* ---- env.jni.content.{insert,update,delete} -------------------------
 *
 * Same fan-in pattern as content.query: one worker dispatch, all the
 * ContentResolver dance happens server-side.
 *
 * Values are marshaled as Strings via ContentValues.put(String, String).
 * SQLite type affinity coerces these to the column's declared type at
 * write time, which is fine for the contacts/sms/calllog providers we
 * care about. Pass `null` in the JS values object to call putNull().
 *
 * insert(uri, values, cb)             — cb(err, insertedUriString)
 * update(uri, values, sel, args, cb)  — cb(err, rowsAffected)
 * delete(uri, sel, args, cb)          — cb(err, rowsAffected)
 */

typedef struct {
    char* key;
    char* val;     /* NULL means putNull */
} ContentKV;

typedef struct {
    /* WRITE: insert + update share this much */
    char* uri_str;
    char* uri_cls;
    char* uri_field;
    ContentKV* kvs;
    int n_kvs;
    /* UPDATE + DELETE: where clause */
    char* selection;
    char** sel_args;
    int n_sel_args;
    JsCb* callback;
} ContentWriteTask;

static void content_write_task_free(ContentWriteTask* t) {
    if (!t) return;
    free(t->uri_str);
    free(t->uri_cls);
    free(t->uri_field);
    if (t->kvs) {
        for (int i = 0; i < t->n_kvs; i++) {
            free(t->kvs[i].key);
            free(t->kvs[i].val);
        }
        free(t->kvs);
    }
    free(t->selection);
    if (t->sel_args) {
        for (int i = 0; i < t->n_sel_args; i++) free(t->sel_args[i]);
        free(t->sel_args);
    }
    free(t);
}

/* Build a ContentValues from a flat KV list. Uses put(String, String) for
 * non-null values; putNull for nulls. Caller deletes the returned local ref. */
static jobject build_content_values_local(JNIEnv* env, ContentKV* kvs, int n) {
    jclass cvCls = (*env)->FindClass(env, "android/content/ContentValues");
    if (!cvCls) return NULL;
    jmethodID ctor = (*env)->GetMethodID(env, cvCls, "<init>", "()V");
    jmethodID putStr = (*env)->GetMethodID(env, cvCls, "put",
        "(Ljava/lang/String;Ljava/lang/String;)V");
    jmethodID putNull = (*env)->GetMethodID(env, cvCls, "putNull",
        "(Ljava/lang/String;)V");
    if (!ctor || !putStr || !putNull) {
        (*env)->DeleteLocalRef(env, cvCls);
        return NULL;
    }
    jobject cv = (*env)->NewObject(env, cvCls, ctor);
    if (cv) {
        for (int i = 0; i < n; i++) {
            jstring k = (*env)->NewStringUTF(env, kvs[i].key);
            if (kvs[i].val) {
                jstring v = (*env)->NewStringUTF(env, kvs[i].val);
                (*env)->CallVoidMethod(env, cv, putStr, k, v);
                (*env)->DeleteLocalRef(env, v);
            } else {
                (*env)->CallVoidMethod(env, cv, putNull, k);
            }
            (*env)->DeleteLocalRef(env, k);
        }
    }
    (*env)->DeleteLocalRef(env, cvCls);
    return cv;
}

/* Resolve URI from task (string parse or static field). Returns local ref
 * (caller deletes) or NULL on failure with *err_out set. uriCls_out, if not
 * NULL, is set to a local jclass ref the caller must delete. */
static jobject resolve_uri_local(JNIEnv* env, const char* uri_str,
                                 const char* uri_cls, const char* uri_field,
                                 jclass* uriCls_out, char** err_out) {
    *uriCls_out = NULL;
    if (uri_str) {
        jclass uc = find_app_class(env, "android/net/Uri");
        if (!uc) { (*env)->ExceptionClear(env);
                   *err_out = strdup("android.net.Uri not found");
                   return NULL; }
        jmethodID parse = (*env)->GetStaticMethodID(env, uc,
            "parse", "(Ljava/lang/String;)Landroid/net/Uri;");
        if (!parse) { (*env)->ExceptionClear(env);
                      (*env)->DeleteLocalRef(env, uc);
                      *err_out = strdup("Uri.parse not found");
                      return NULL; }
        jstring js = (*env)->NewStringUTF(env, uri_str);
        jobject u = (*env)->CallStaticObjectMethod(env, uc, parse, js);
        (*env)->DeleteLocalRef(env, js);
        char* err = get_exception(env);
        if (err) { (*env)->DeleteLocalRef(env, uc); *err_out = err; return NULL; }
        *uriCls_out = uc;
        return u;
    }
    if (uri_cls && uri_field) {
        jclass uc = find_app_class(env, uri_cls);
        if (!uc) { (*env)->ExceptionClear(env);
                   *err_out = strdup("URI class not found");
                   return NULL; }
        jfieldID fid = (*env)->GetStaticFieldID(env, uc, uri_field,
            "Landroid/net/Uri;");
        if (!fid) { (*env)->ExceptionClear(env);
                    (*env)->DeleteLocalRef(env, uc);
                    *err_out = strdup("URI field not found");
                    return NULL; }
        jobject u = (*env)->GetStaticObjectField(env, uc, fid);
        *uriCls_out = uc;
        return u;
    }
    *err_out = strdup("no URI provided");
    return NULL;
}

/* Get the ContentResolver from g_activity. Returns local ref; caller deletes. */
static jobject get_resolver_local(JNIEnv* env, char** err_out) {
    jclass actCls = (*env)->GetObjectClass(env, g_activity);
    jmethodID getCR = (*env)->GetMethodID(env, actCls,
        "getContentResolver", "()Landroid/content/ContentResolver;");
    (*env)->DeleteLocalRef(env, actCls);
    if (!getCR) { (*env)->ExceptionClear(env);
                  *err_out = strdup("getContentResolver missing");
                  return NULL; }
    jobject r = (*env)->CallObjectMethod(env, g_activity, getCR);
    char* err = get_exception(env);
    if (err) { *err_out = err; return NULL; }
    if (!r) { *err_out = strdup("ContentResolver null"); return NULL; }
    return r;
}

/* ---- insert ---- */

static void* content_insert_worker(void* arg) {
    ContentWriteTask* task = (ContentWriteTask*)arg;
    PendingResult r = {0};
    r.callback = task->callback;
    r.type = RESULT_ERROR;

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    jclass uriCls = NULL, resolverCls = NULL;
    jobject uriObj = NULL, resolver = NULL, cv = NULL, insertedUri = NULL;

    char* err = NULL;
    resolver = get_resolver_local(env, &err);
    if (!resolver) { r.error = err; goto out; }

    uriObj = resolve_uri_local(env, task->uri_str, task->uri_cls,
                               task->uri_field, &uriCls, &err);
    if (!uriObj) { r.error = err; goto out; }

    cv = build_content_values_local(env, task->kvs, task->n_kvs);
    if (!cv) { (*env)->ExceptionClear(env);
               r.error = strdup("ContentValues build failed"); goto out; }

    resolverCls = (*env)->GetObjectClass(env, resolver);
    jmethodID insertM = (*env)->GetMethodID(env, resolverCls, "insert",
        "(Landroid/net/Uri;Landroid/content/ContentValues;)Landroid/net/Uri;");
    if (!insertM) { (*env)->ExceptionClear(env);
                    r.error = strdup("ContentResolver.insert missing");
                    goto out; }

    insertedUri = (*env)->CallObjectMethod(env, resolver, insertM, uriObj, cv);
    err = get_exception(env);
    if (err) { r.error = err; goto out; }

    if (!insertedUri) {
        r.type = RESULT_STRING;
        r.value.sval = NULL;  /* null result */
    } else {
        jclass u2cls = (*env)->GetObjectClass(env, insertedUri);
        jmethodID toStr = (*env)->GetMethodID(env, u2cls, "toString",
                                              "()Ljava/lang/String;");
        (*env)->DeleteLocalRef(env, u2cls);
        if (!toStr) { (*env)->ExceptionClear(env);
                      r.error = strdup("Uri.toString missing"); goto out; }
        jstring js = (jstring)(*env)->CallObjectMethod(env, insertedUri, toStr);
        if (js) {
            const char* s = (*env)->GetStringUTFChars(env, js, NULL);
            r.type = RESULT_STRING;
            r.value.sval = s ? strdup(s) : NULL;
            if (s) (*env)->ReleaseStringUTFChars(env, js, s);
            (*env)->DeleteLocalRef(env, js);
        } else {
            r.type = RESULT_STRING;
            r.value.sval = NULL;
        }
    }

out:
    if (insertedUri) (*env)->DeleteLocalRef(env, insertedUri);
    if (resolverCls) (*env)->DeleteLocalRef(env, resolverCls);
    if (cv)          (*env)->DeleteLocalRef(env, cv);
    if (uriObj)      (*env)->DeleteLocalRef(env, uriObj);
    if (uriCls)      (*env)->DeleteLocalRef(env, uriCls);
    if (resolver)    (*env)->DeleteLocalRef(env, resolver);
    (*g_vm)->DetachCurrentThread(g_vm);
    push_result(r);
    content_write_task_free(task);
    return NULL;
}

/* ---- update ---- */

static void* content_update_worker(void* arg) {
    ContentWriteTask* task = (ContentWriteTask*)arg;
    PendingResult r = {0};
    r.callback = task->callback;
    r.type = RESULT_ERROR;

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    jclass uriCls = NULL, resolverCls = NULL;
    jobject uriObj = NULL, resolver = NULL, cv = NULL;
    jobjectArray selArgs = NULL;
    jstring jsel = NULL;

    char* err = NULL;
    resolver = get_resolver_local(env, &err);
    if (!resolver) { r.error = err; goto out; }

    uriObj = resolve_uri_local(env, task->uri_str, task->uri_cls,
                               task->uri_field, &uriCls, &err);
    if (!uriObj) { r.error = err; goto out; }

    cv = build_content_values_local(env, task->kvs, task->n_kvs);
    if (!cv) { (*env)->ExceptionClear(env);
               r.error = strdup("ContentValues build failed"); goto out; }

    if (task->sel_args && task->n_sel_args > 0) {
        selArgs = build_string_array_local(env, task->sel_args,
                                           task->n_sel_args);
        if (!selArgs) { (*env)->ExceptionClear(env);
                        r.error = strdup("selArgs alloc failed"); goto out; }
    }
    if (task->selection) jsel = (*env)->NewStringUTF(env, task->selection);

    resolverCls = (*env)->GetObjectClass(env, resolver);
    jmethodID updateM = (*env)->GetMethodID(env, resolverCls, "update",
        "(Landroid/net/Uri;Landroid/content/ContentValues;"
        "Ljava/lang/String;[Ljava/lang/String;)I");
    if (!updateM) { (*env)->ExceptionClear(env);
                    r.error = strdup("ContentResolver.update missing");
                    goto out; }

    jint n = (*env)->CallIntMethod(env, resolver, updateM,
                                   uriObj, cv, jsel, selArgs);
    err = get_exception(env);
    if (err) { r.error = err; goto out; }

    r.type = RESULT_INT;
    r.value.ival = n;

out:
    if (jsel)        (*env)->DeleteLocalRef(env, jsel);
    if (selArgs)     (*env)->DeleteLocalRef(env, selArgs);
    if (resolverCls) (*env)->DeleteLocalRef(env, resolverCls);
    if (cv)          (*env)->DeleteLocalRef(env, cv);
    if (uriObj)      (*env)->DeleteLocalRef(env, uriObj);
    if (uriCls)      (*env)->DeleteLocalRef(env, uriCls);
    if (resolver)    (*env)->DeleteLocalRef(env, resolver);
    (*g_vm)->DetachCurrentThread(g_vm);
    push_result(r);
    content_write_task_free(task);
    return NULL;
}

/* ---- delete ---- */

static void* content_delete_worker(void* arg) {
    ContentWriteTask* task = (ContentWriteTask*)arg;
    PendingResult r = {0};
    r.callback = task->callback;
    r.type = RESULT_ERROR;

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    jclass uriCls = NULL, resolverCls = NULL;
    jobject uriObj = NULL, resolver = NULL;
    jobjectArray selArgs = NULL;
    jstring jsel = NULL;

    char* err = NULL;
    resolver = get_resolver_local(env, &err);
    if (!resolver) { r.error = err; goto out; }

    uriObj = resolve_uri_local(env, task->uri_str, task->uri_cls,
                               task->uri_field, &uriCls, &err);
    if (!uriObj) { r.error = err; goto out; }

    if (task->sel_args && task->n_sel_args > 0) {
        selArgs = build_string_array_local(env, task->sel_args,
                                           task->n_sel_args);
        if (!selArgs) { (*env)->ExceptionClear(env);
                        r.error = strdup("selArgs alloc failed"); goto out; }
    }
    if (task->selection) jsel = (*env)->NewStringUTF(env, task->selection);

    resolverCls = (*env)->GetObjectClass(env, resolver);
    jmethodID deleteM = (*env)->GetMethodID(env, resolverCls, "delete",
        "(Landroid/net/Uri;Ljava/lang/String;[Ljava/lang/String;)I");
    if (!deleteM) { (*env)->ExceptionClear(env);
                    r.error = strdup("ContentResolver.delete missing");
                    goto out; }

    jint n = (*env)->CallIntMethod(env, resolver, deleteM,
                                   uriObj, jsel, selArgs);
    err = get_exception(env);
    if (err) { r.error = err; goto out; }

    r.type = RESULT_INT;
    r.value.ival = n;

out:
    if (jsel)        (*env)->DeleteLocalRef(env, jsel);
    if (selArgs)     (*env)->DeleteLocalRef(env, selArgs);
    if (resolverCls) (*env)->DeleteLocalRef(env, resolverCls);
    if (uriObj)      (*env)->DeleteLocalRef(env, uriObj);
    if (uriCls)      (*env)->DeleteLocalRef(env, uriCls);
    if (resolver)    (*env)->DeleteLocalRef(env, resolver);
    (*g_vm)->DetachCurrentThread(g_vm);
    push_result(r);
    content_write_task_free(task);
    return NULL;
}

/* ---- JS entry points: marshal task args from JS, spawn worker ---- */

/* Read uri arg (string or {cls, field}) into the task. Returns 0 on success. */
static int parse_uri_arg(JSContext* ctx, JSValueConst v, ContentWriteTask* t) {
    if (JS_IsString(v)) {
        t->uri_str = js_to_cstring(ctx, v);
        return 0;
    }
    if (JS_IsObject(v)) {
        JSValue cv = js_get_prop(ctx, v, "cls");
        JSValue fv = js_get_prop(ctx, v, "field");
        t->uri_cls = JS_IsString(cv) ? js_to_cstring(ctx, cv) : NULL;
        t->uri_field = JS_IsString(fv) ? js_to_cstring(ctx, fv) : NULL;
        JS_FreeValue(ctx, cv);
        JS_FreeValue(ctx, fv);
        if (t->uri_cls) {
            for (char* p = t->uri_cls; *p; p++) if (*p == '.') *p = '/';
        }
        if (!t->uri_cls || !t->uri_field) return -1;
        return 0;
    }
    return -1;
}

/* Walk own enumerable string keys of a JS object into a flat ContentKV[].
 * Numbers and bools are coerced to strings; null/undefined → putNull.
 * Caller frees the returned ContentKV[] via content_write_task_free.
 *
 * Returns the kv count and sets *out to the allocated array. */
static int parse_values_arg(JSContext* ctx, JSValueConst v,
                            ContentKV** out, int* out_n) {
    *out = NULL; *out_n = 0;
    if (!JS_IsObject(v)) return -1;
    JSPropertyEnum* names = NULL;
    uint32_t names_len = 0;
    if (JS_GetOwnPropertyNames(ctx, &names, &names_len, v,
                               JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0) {
        js_clear_exception(ctx);
        names = NULL;
        names_len = 0;
    }
    size_t n = names_len;
    if (n > 64) n = 64;
    ContentKV* kvs = calloc(n, sizeof(ContentKV));
    int count = 0;
    char buf[64];
    for (size_t i = 0; i < n; i++) {
        const char* k = JS_AtomToCString(ctx, names[i].atom);
        if (!k) js_clear_exception(ctx);
        kvs[count].key = strdup(k ? k : "");
        if (k) JS_FreeCString(ctx, k);
        JSValue val = JS_GetProperty(ctx, v, names[i].atom);
        if (JS_IsException(val)) { js_clear_exception(ctx); val = JS_UNDEFINED; }
        if (JS_IsNull(val) || JS_IsUndefined(val)) {
            kvs[count].val = NULL;
        } else if (JS_IsString(val)) {
            kvs[count].val = js_to_cstring(ctx, val);
        } else if (JS_IsBool(val)) {
            kvs[count].val = strdup(js_to_bool(ctx, val) ? "1" : "0");
        } else if (JS_IsNumber(val)) {
            double d = js_to_number(ctx, val);
            /* Whole-number doubles serialize without ".0" so SQLite stores
             * them as INTEGER under affinity. */
            if (d == (double)(long long)d) {
                snprintf(buf, sizeof(buf), "%lld", (long long)d);
            } else {
                snprintf(buf, sizeof(buf), "%g", d);
            }
            kvs[count].val = strdup(buf);
        } else {
            kvs[count].val = NULL;
        }
        JS_FreeValue(ctx, val);
        count++;
    }
    if (names) JS_FreePropertyEnum(ctx, names, names_len);
    *out = kvs;
    *out_n = count;
    return 0;
}

/* js_jni_content_insert(uri, values, cb) */
static JSValue js_jni_content_insert(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    (void)thisObject;
    if (argc < 3) return JS_UNDEFINED;

    ContentWriteTask* task = calloc(1, sizeof(ContentWriteTask));
    if (parse_uri_arg(ctx, args[0], task) != 0) {
        content_write_task_free(task);
        return JS_UNDEFINED;
    }
    parse_values_arg(ctx, args[1], &task->kvs, &task->n_kvs);

    JsCb* cb = extract_callback(ctx, args, argc, 2);
    if (!cb) { content_write_task_free(task); return JS_UNDEFINED; }
    task->callback = cb;

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, content_insert_worker, task);
    pthread_attr_destroy(&attr);
    return JS_UNDEFINED;
}

/* js_jni_content_update(uri, values, sel, args, cb) */
static JSValue js_jni_content_update(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    (void)thisObject;
    if (argc < 5) return JS_UNDEFINED;

    ContentWriteTask* task = calloc(1, sizeof(ContentWriteTask));
    if (parse_uri_arg(ctx, args[0], task) != 0) {
        content_write_task_free(task);
        return JS_UNDEFINED;
    }
    parse_values_arg(ctx, args[1], &task->kvs, &task->n_kvs);

    if (JS_IsString(args[2])) {
        task->selection = js_to_cstring(ctx, args[2]);
    }
    task->sel_args = js_array_to_cstrings(ctx, args[3], 32, &task->n_sel_args);

    JsCb* cb = extract_callback(ctx, args, argc, 4);
    if (!cb) { content_write_task_free(task); return JS_UNDEFINED; }
    task->callback = cb;

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, content_update_worker, task);
    pthread_attr_destroy(&attr);
    return JS_UNDEFINED;
}

/* js_jni_content_delete(uri, sel, args, cb) */
static JSValue js_jni_content_delete(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    (void)thisObject;
    if (argc < 4) return JS_UNDEFINED;

    ContentWriteTask* task = calloc(1, sizeof(ContentWriteTask));
    if (parse_uri_arg(ctx, args[0], task) != 0) {
        content_write_task_free(task);
        return JS_UNDEFINED;
    }

    if (JS_IsString(args[1])) {
        task->selection = js_to_cstring(ctx, args[1]);
    }
    task->sel_args = js_array_to_cstrings(ctx, args[2], 32, &task->n_sel_args);

    JsCb* cb = extract_callback(ctx, args, argc, 3);
    if (!cb) { content_write_task_free(task); return JS_UNDEFINED; }
    task->callback = cb;

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, content_delete_worker, task);
    pthread_attr_destroy(&attr);
    return JS_UNDEFINED;
}

/* ---- env.jni.content.observe / unobserve — live ContentObserver ----
 *
 * observe(uri, cb) -> handle (number, -1 on failure)
 *   Registers a ContentObserver on `uri` (notifyForDescendants=true). On any
 *   change the provider notifies, cb(method, [selfChange, uriString]) fires on
 *   the JS thread during jni_bridge_pump — which sets needs_render, so the UI
 *   refreshes with no polling. Keep the returned handle and pass it to
 *   unobserve() when the widget is destroyed, else the observer (and its global
 *   ref) leak. Synchronous: registerContentObserver does no I/O.
 *
 * unobserve(handle)
 *   Unregisters the observer and frees the handle + proxy slot.
 *
 * Requires the JsContentObserver shim in the DEX (g_shims) — older builds
 * return -1 from observe(), so JS callers should fall back to polling.
 */

/* getContentResolver() on the main thread. Caller owns the returned local ref. */
static jobject get_content_resolver(JNIEnv* env) {
    jclass actCls = (*env)->GetObjectClass(env, g_activity);
    jmethodID getCR = (*env)->GetMethodID(env, actCls,
        "getContentResolver", "()Landroid/content/ContentResolver;");
    (*env)->DeleteLocalRef(env, actCls);
    if (!getCR) { if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
                  return NULL; }
    jobject resolver = (*env)->CallObjectMethod(env, g_activity, getCR);
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); return NULL; }
    return resolver;
}

static JSValue js_jni_content_observe(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    (void)thisObject;
    if (argc < 2 || !JS_IsString(args[0]))
        return JS_NewInt32(ctx, -1);
    JSValueConst fn = args[1];
    if (!JS_IsObject(fn) || !JS_IsFunction(ctx, fn)) return JS_NewInt32(ctx, -1);
    char* uri = js_to_cstring(ctx, args[0]);
    if (!uri) return JS_NewInt32(ctx, -1);

    int att; JNIEnv* env = jni_bridge_get_env(&att);
    if (!env) { free(uri); return JS_NewInt32(ctx, -1); }

    int handle = create_proxy_handle(env, "android/database/ContentObserver",
                                     ctx, fn);
    if (handle < 0) {
        jni_bridge_release_env(att); free(uri);
        return JS_NewInt32(ctx, -1);
    }
    jobject observer = handle_get(handle);

    int ok = 0;
    jobject resolver = get_content_resolver(env);
    if (resolver) {
        jobject uriObj = NULL;
        jclass uriCls = find_app_class(env, "android/net/Uri");
        if (uriCls) {
            jmethodID parse = (*env)->GetStaticMethodID(env, uriCls, "parse",
                "(Ljava/lang/String;)Landroid/net/Uri;");
            if (parse) {
                jstring js = (*env)->NewStringUTF(env, uri);
                uriObj = (*env)->CallStaticObjectMethod(env, uriCls, parse, js);
                (*env)->DeleteLocalRef(env, js);
            }
            (*env)->DeleteLocalRef(env, uriCls);
        }
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        if (uriObj) {
            jclass resCls = (*env)->GetObjectClass(env, resolver);
            jmethodID reg = (*env)->GetMethodID(env, resCls,
                "registerContentObserver",
                "(Landroid/net/Uri;ZLandroid/database/ContentObserver;)V");
            if (reg) {
                (*env)->CallVoidMethod(env, resolver, reg, uriObj,
                                       (jboolean)JNI_TRUE, observer);
                if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
                else ok = 1;
            }
            (*env)->DeleteLocalRef(env, resCls);
            (*env)->DeleteLocalRef(env, uriObj);
        }
        (*env)->DeleteLocalRef(env, resolver);
    }

    if (!ok) { handle_free(env, handle); handle = -1; }
    jni_bridge_release_env(att);
    free(uri);
    return JS_NewInt32(ctx, handle);
}

static JSValue js_jni_content_unobserve(JSContext* ctx, JSValueConst thisObject,
        int argc, JSValueConst* args) {
    (void)thisObject;
    if (argc < 1 || !JS_IsNumber(args[0]))
        return JS_UNDEFINED;
    int handle = (int)js_to_number(ctx, args[0]);
    if (handle < 0) return JS_UNDEFINED;

    int att; JNIEnv* env = jni_bridge_get_env(&att);
    if (!env) return JS_UNDEFINED;

    jobject observer = handle_get(handle);
    if (observer) {
        jobject resolver = get_content_resolver(env);
        if (resolver) {
            jclass resCls = (*env)->GetObjectClass(env, resolver);
            jmethodID unreg = (*env)->GetMethodID(env, resCls,
                "unregisterContentObserver",
                "(Landroid/database/ContentObserver;)V");
            if (unreg) {
                (*env)->CallVoidMethod(env, resolver, unreg, observer);
                if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
            }
            (*env)->DeleteLocalRef(env, resCls);
            (*env)->DeleteLocalRef(env, resolver);
        }
        handle_free(env, handle);
    }
    jni_bridge_release_env(att);
    return JS_UNDEFINED;
}

/* Make sure the JniHandle class exists in ctx's runtime and has its
 * prototype (valueOf/toString) in ctx. The class id is allocated once per
 * process; the class is registered once per runtime; the prototype is
 * installed once per context (a fresh context starts with JS_NULL there). */
static void ensure_handle_class(JSContext* ctx) {
    JSRuntime* rt = JS_GetRuntime(ctx);
    if (!g_handle_class_id) JS_NewClassID(&g_handle_class_id);
    if (!JS_IsRegisteredClass(rt, g_handle_class_id)) {
        JSClassDef def;
        memset(&def, 0, sizeof def);
        def.class_name = "JniHandle";
        def.finalizer = handle_js_finalize;
        if (JS_NewClass(rt, g_handle_class_id, &def) < 0) {
            LOGE("JniHandle class registration failed");
            return;
        }
    }
    JSValue cur = JS_GetClassProto(ctx, g_handle_class_id);
    int has_proto = JS_IsObject(cur);
    JS_FreeValue(ctx, cur);
    if (has_proto) return;
    JSValue proto = JS_NewObject(ctx);
    if (JS_IsException(proto)) { js_clear_exception(ctx); return; }
    JS_DefinePropertyValueStr(ctx, proto, "valueOf",
        js_ok(ctx, JS_NewCFunction(ctx, handle_js_valueOf, "valueOf", 0)),
        JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
    JS_DefinePropertyValueStr(ctx, proto, "toString",
        js_ok(ctx, JS_NewCFunction(ctx, handle_js_toString, "toString", 0)),
        JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
    JS_SetClassProto(ctx, g_handle_class_id, proto);   /* takes ownership */
}

void jni_bridge_register(JSContext* ctx, JSValueConst env) {
    if (g_ctx && g_ctx != ctx) {
        /* Context swapped without jni_bridge_forget_js(): the old context is
         * presumably already gone, so its values can't be freed -- just
         * forget them. Queued proxy invocations then find no callback and are
         * dropped; in-flight async results fail live_cb_take() in the pump
         * (which frees their boxes). Proxy boxes are only referenced from
         * g_proxy_cb, so their memory goes now (their JSValues do not). */
        g_live_cb_count = 0;
        for (int i = 0; i < MAX_PROXIES; i++) {
            free(g_proxy_cb[i]);
            g_proxy_cb[i] = NULL;
        }
        LOGI("JNI bridge: JS context swapped, dropped stale callbacks");
    }
    g_ctx = ctx;

    ensure_handle_class(ctx);

    JSValue jni = JS_NewObject(ctx);

    reg_func(ctx, jni, "findClass", js_jni_findClass);
    reg_func(ctx, jni, "newObject", js_jni_newObject);
    reg_func(ctx, jni, "call", js_jni_call);
    reg_func(ctx, jni, "callStatic", js_jni_callStatic);
    reg_func(ctx, jni, "getField", js_jni_getField);
    reg_func(ctx, jni, "getStaticField", js_jni_getStaticField);
    reg_func(ctx, jni, "release", js_jni_release);
    reg_func(ctx, jni, "pin", js_jni_pin);
    reg_func(ctx, jni, "stats", js_jni_stats);
    reg_func(ctx, jni, "getActivity", js_jni_getActivity);
    reg_func(ctx, jni, "getService", js_jni_getService);
    reg_func(ctx, jni, "newArray", js_jni_newArray);
    reg_func(ctx, jni, "setElement", js_jni_setElement);
    reg_func(ctx, jni, "getArrayLength", js_jni_getArrayLength);
    reg_func(ctx, jni, "getArrayElement", js_jni_getArrayElement);
    reg_func(ctx, jni, "callSync", js_jni_callSync);
    reg_func(ctx, jni, "callStaticSync", js_jni_callStaticSync);
    reg_func(ctx, jni, "readBuffer", js_jni_readBuffer);
    reg_func(ctx, jni, "writeBuffer", js_jni_writeBuffer);
    reg_func(ctx, jni, "createProxy", js_jni_createProxy);

    /* env.jni.content — namespaced ContentResolver helpers. */
    JSValue content = JS_NewObject(ctx);
    reg_func(ctx, content, "query", js_jni_content_query);
    reg_func(ctx, content, "insert", js_jni_content_insert);
    reg_func(ctx, content, "update", js_jni_content_update);
    reg_func(ctx, content, "delete", js_jni_content_delete);
    reg_func(ctx, content, "observe", js_jni_content_observe);
    reg_func(ctx, content, "unobserve", js_jni_content_unobserve);
    set_prop(ctx, jni, "content", content);

    set_prop(ctx, jni, "HANDLE_MAX", JS_NewInt32(ctx, JNI_BRIDGE_MAX_HANDLES));

    set_prop(ctx, env, "jni", jni);
}
