/*
 * jni_bridge.c — Universal async JS-to-JNI bridge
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

#include "jni_bridge.h"
#include <android/log.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>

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
} Handle;

static JavaVM* g_vm = NULL;
static jobject g_activity = NULL;      /* global ref */
static jobject g_classloader = NULL;   /* global ref — Activity's ClassLoader */
static jmethodID g_loadClass = NULL;   /* ClassLoader.loadClass(String) */
static Handle g_handles[JNI_BRIDGE_MAX_HANDLES];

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
    RESULT_ERROR     /* char* error message */
} ResultType;

typedef struct {
    ResultType type;
    union {
        int handle;
        int ival;
        double dval;
        int bval;
        char* sval;     /* malloc'd */
    } value;
    char* error;        /* malloc'd or NULL */
    JSObjectRef callback;  /* GC-protected */
} PendingResult;

static pthread_mutex_t g_mutex = PTHREAD_MUTEX_INITIALIZER;
static PendingResult g_pending[MAX_PENDING];
static int g_pending_count = 0;

static void push_result(PendingResult r) {
    pthread_mutex_lock(&g_mutex);
    if (g_pending_count < MAX_PENDING) {
        g_pending[g_pending_count++] = r;
    } else {
        LOGE("JNI result queue full, dropping");
        free(r.error);
        if (r.type == RESULT_STRING) free(r.value.sval);
    }
    pthread_mutex_unlock(&g_mutex);
}

/* ---- Handle operations (thread-safe via global refs) ---- */

static int handle_alloc_global(jobject global_ref, HandleType type) {
    /* Caller must pass a global ref (already created). No JNIEnv needed. */
    if (!global_ref) return -1;
    for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) {
        if (g_handles[i].type == HANDLE_NONE) {
            g_handles[i].ref = global_ref;
            g_handles[i].type = type;
            return i;
        }
    }
    LOGE("Handle table full!");
    return -1;
}

static jobject handle_get(int h) {
    if (h < 1 || h >= JNI_BRIDGE_MAX_HANDLES) return NULL;
    return g_handles[h].ref;
}

static HandleType handle_type_get(int h) {
    if (h < 1 || h >= JNI_BRIDGE_MAX_HANDLES) return HANDLE_NONE;
    return g_handles[h].type;
}

static void handle_free(JNIEnv* env, int h) {
    if (h < 1 || h >= JNI_BRIDGE_MAX_HANDLES) return;
    if (g_handles[h].ref) {
        (*env)->DeleteGlobalRef(env, g_handles[h].ref);
    }
    g_handles[h].ref = NULL;
    g_handles[h].type = HANDLE_NONE;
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

#define MAX_ARGS 32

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
    JSObjectRef callback; /* GC-protected */
} WorkTask;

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
                                              JSObjectRef callback) {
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
    return r;
}

/* ---- Dispatch call by return type (on worker thread) ---- */

typedef jobject (*CallFn)(JNIEnv*, void* target, jmethodID, jvalue*);

static PendingResult do_instance_call(JNIEnv* env, jobject obj, jmethodID mid,
                                       jvalue* jargs, ParsedSig* sig,
                                       JSObjectRef callback) {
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
                                     JSObjectRef callback) {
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

static void* worker_thread(void* arg) {
    WorkTask* task = (WorkTask*)arg;
    PendingResult r = {0};
    r.callback = task->callback;

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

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
            }
            break;
        }
    }

    (*g_vm)->DetachCurrentThread(g_vm);
    push_result(r);
    free_task(task);
    return NULL;
}

/* ---- Launch async task ---- */

static void launch_task(WorkTask* task) {
    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, worker_thread, task);
    pthread_attr_destroy(&attr);
}

/* ---- JS helpers ---- */

static char* js_to_cstring(JSContextRef ctx, JSValueRef val) {
    if (!val || !JSValueIsString(ctx, val)) return NULL;
    JSStringRef js_str = JSValueToStringCopy(ctx, val, NULL);
    if (!js_str) return NULL;
    size_t len = JSStringGetMaximumUTF8CStringSize(js_str);
    char* buf = malloc(len);
    JSStringGetUTF8CString(js_str, buf, len);
    JSStringRelease(js_str);
    return buf;
}

/* Serialize JS args array into SerArg array (on main/JS thread) */
static int serialize_args(JSContextRef ctx, JSObjectRef js_array, ParsedSig* sig,
                          SerArg* out) {
    if (!js_array) return 0;
    for (int i = 0; i < sig->count; i++) {
        JSValueRef arg = JSObjectGetPropertyAtIndex(ctx, js_array, i, NULL);
        if (!arg) arg = JSValueMakeUndefined(ctx);

        switch (sig->types[i]) {
            case 'Z':
                out[i].type = SARG_BOOL;
                out[i].z = JSValueToBoolean(ctx, arg) ? JNI_TRUE : JNI_FALSE;
                break;
            case 'B': case 'C': case 'S': case 'I':
                out[i].type = SARG_INT;
                out[i].i = (jint)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'J':
                out[i].type = SARG_LONG;
                out[i].j = (jlong)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'F':
                out[i].type = SARG_FLOAT;
                out[i].f = (jfloat)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'D':
                out[i].type = SARG_DOUBLE;
                out[i].d = (jdouble)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'L':
                if (JSValueIsNull(ctx, arg) || JSValueIsUndefined(ctx, arg)) {
                    out[i].type = SARG_NULL;
                } else if (JSValueIsString(ctx, arg)) {
                    out[i].type = SARG_STRING;
                    out[i].s = js_to_cstring(ctx, arg);
                } else if (JSValueIsNumber(ctx, arg)) {
                    out[i].type = SARG_HANDLE;
                    out[i].handle = (int)JSValueToNumber(ctx, arg, NULL);
                } else {
                    out[i].type = SARG_NULL;
                }
                break;
            case '[':
                if (JSValueIsNumber(ctx, arg)) {
                    out[i].type = SARG_HANDLE;
                    out[i].handle = (int)JSValueToNumber(ctx, arg, NULL);
                } else {
                    out[i].type = SARG_NULL;
                }
                break;
            default:
                out[i].type = SARG_NULL;
                break;
        }
    }
    return sig->count;
}

/* Helper to register a function on a JSObjectRef */
static void reg_func(JSContextRef ctx, JSObjectRef obj, const char* name,
                     JSObjectCallAsFunctionCallback cb) {
    JSStringRef fname = JSStringCreateWithUTF8CString(name);
    JSObjectRef func = JSObjectMakeFunctionWithCallback(ctx, fname, cb);
    JSObjectSetProperty(ctx, obj, fname, func, kJSPropertyAttributeNone, NULL);
    JSStringRelease(fname);
}

static void set_prop(JSContextRef ctx, JSObjectRef obj, const char* name, JSValueRef val) {
    JSStringRef key = JSStringCreateWithUTF8CString(name);
    JSObjectSetProperty(ctx, obj, key, val, kJSPropertyAttributeNone, NULL);
    JSStringRelease(key);
}

/* Extract and GC-protect callback from args */
static JSObjectRef extract_callback(JSContextRef ctx, const JSValueRef args[],
                                     size_t argc, int cb_index) {
    if ((int)argc <= cb_index) return NULL;
    JSValueRef val = args[cb_index];
    if (!val || !JSValueIsObject(ctx, val)) return NULL;
    JSObjectRef fn = JSValueToObject(ctx, val, NULL);
    if (!fn || !JSObjectIsFunction(ctx, fn)) return NULL;
    JSValueProtect(ctx, fn);
    return fn;
}

/* ---- JS callback functions ---- */

/* env.jni.findClass(className, callback) */
static JSValueRef js_jni_findClass(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 2) return JSValueMakeUndefined(ctx);

    char* name = js_to_cstring(ctx, args[0]);
    if (!name) return JSValueMakeUndefined(ctx);

    /* Convert dots to slashes */
    for (char* p = name; *p; p++) if (*p == '.') *p = '/';

    JSObjectRef cb = extract_callback(ctx, args, argc, 1);
    if (!cb) { free(name); return JSValueMakeUndefined(ctx); }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_FIND_CLASS;
    task->class_name = name;
    task->callback = cb;
    launch_task(task);
    return JSValueMakeUndefined(ctx);
}

/* env.jni.newObject(classHandle, sig, argsArray, callback) */
static JSValueRef js_jni_newObject(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 3) return JSValueMakeUndefined(ctx);

    int cls_h = (int)JSValueToNumber(ctx, args[0], NULL);
    char* sig = js_to_cstring(ctx, args[1]);
    if (!sig) return JSValueMakeUndefined(ctx);

    ParsedSig ps = parse_sig(sig);

    JSObjectRef js_args = NULL;
    int cb_idx = 2;
    if (argc >= 3 && JSValueIsObject(ctx, args[2]) && !JSObjectIsFunction(ctx, JSValueToObject(ctx, args[2], NULL))) {
        js_args = JSValueToObject(ctx, args[2], NULL);
        cb_idx = 3;
    }

    JSObjectRef cb = extract_callback(ctx, args, argc, cb_idx);
    if (!cb) { free(sig); return JSValueMakeUndefined(ctx); }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_NEW_OBJECT;
    task->obj_handle = cls_h;
    task->sig = sig;
    task->callback = cb;
    if (js_args) task->arg_count = serialize_args(ctx, js_args, &ps, task->args);
    launch_task(task);
    return JSValueMakeUndefined(ctx);
}

/* env.jni.call(objHandle, methodName, sig, argsArray, callback) */
static JSValueRef js_jni_call(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 4) return JSValueMakeUndefined(ctx);

    int obj_h = (int)JSValueToNumber(ctx, args[0], NULL);
    char* method_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!method_name || !sig) { free(method_name); free(sig); return JSValueMakeUndefined(ctx); }

    ParsedSig ps = parse_sig(sig);

    JSObjectRef js_args = NULL;
    int cb_idx = 3;
    if (argc >= 4 && JSValueIsObject(ctx, args[3]) && !JSObjectIsFunction(ctx, JSValueToObject(ctx, args[3], NULL))) {
        js_args = JSValueToObject(ctx, args[3], NULL);
        cb_idx = 4;
    }

    JSObjectRef cb = extract_callback(ctx, args, argc, cb_idx);
    if (!cb) { free(method_name); free(sig); return JSValueMakeUndefined(ctx); }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_CALL;
    task->obj_handle = obj_h;
    task->method_name = method_name;
    task->sig = sig;
    task->callback = cb;
    if (js_args) task->arg_count = serialize_args(ctx, js_args, &ps, task->args);
    launch_task(task);
    return JSValueMakeUndefined(ctx);
}

/* env.jni.callStatic(className, methodName, sig, argsArray, callback) */
static JSValueRef js_jni_callStatic(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 4) return JSValueMakeUndefined(ctx);

    char* class_name = js_to_cstring(ctx, args[0]);
    char* method_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!class_name || !method_name || !sig) {
        free(class_name); free(method_name); free(sig);
        return JSValueMakeUndefined(ctx);
    }

    for (char* p = class_name; *p; p++) if (*p == '.') *p = '/';

    ParsedSig ps = parse_sig(sig);

    JSObjectRef js_args = NULL;
    int cb_idx = 3;
    if (argc >= 4 && JSValueIsObject(ctx, args[3]) && !JSObjectIsFunction(ctx, JSValueToObject(ctx, args[3], NULL))) {
        js_args = JSValueToObject(ctx, args[3], NULL);
        cb_idx = 4;
    }

    JSObjectRef cb = extract_callback(ctx, args, argc, cb_idx);
    if (!cb) { free(class_name); free(method_name); free(sig); return JSValueMakeUndefined(ctx); }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_CALL_STATIC;
    task->class_name = class_name;
    task->method_name = method_name;
    task->sig = sig;
    task->callback = cb;
    if (js_args) task->arg_count = serialize_args(ctx, js_args, &ps, task->args);
    launch_task(task);
    return JSValueMakeUndefined(ctx);
}

/* env.jni.getField(objHandle, fieldName, sig, callback) */
static JSValueRef js_jni_getField(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 4) return JSValueMakeUndefined(ctx);

    int obj_h = (int)JSValueToNumber(ctx, args[0], NULL);
    char* field_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!field_name || !sig) { free(field_name); free(sig); return JSValueMakeUndefined(ctx); }

    JSObjectRef cb = extract_callback(ctx, args, argc, 3);
    if (!cb) { free(field_name); free(sig); return JSValueMakeUndefined(ctx); }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_GET_FIELD;
    task->obj_handle = obj_h;
    task->method_name = field_name; /* reuse field for field name */
    task->sig = sig;
    task->callback = cb;
    launch_task(task);
    return JSValueMakeUndefined(ctx);
}

/* env.jni.getStaticField(className, fieldName, sig, callback) */
static JSValueRef js_jni_getStaticField(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 4) return JSValueMakeUndefined(ctx);

    char* class_name = js_to_cstring(ctx, args[0]);
    char* field_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!class_name || !field_name || !sig) {
        free(class_name); free(field_name); free(sig);
        return JSValueMakeUndefined(ctx);
    }

    for (char* p = class_name; *p; p++) if (*p == '.') *p = '/';

    JSObjectRef cb = extract_callback(ctx, args, argc, 3);
    if (!cb) { free(class_name); free(field_name); free(sig); return JSValueMakeUndefined(ctx); }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_GET_STATIC_FIELD;
    task->class_name = class_name;
    task->method_name = field_name;
    task->sig = sig;
    task->callback = cb;
    launch_task(task);
    return JSValueMakeUndefined(ctx);
}

/* env.jni.getService(name, callback) */
static JSValueRef js_jni_getService(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 2) return JSValueMakeUndefined(ctx);

    char* svc_name = js_to_cstring(ctx, args[0]);
    if (!svc_name) return JSValueMakeUndefined(ctx);

    JSObjectRef cb = extract_callback(ctx, args, argc, 1);
    if (!cb) { free(svc_name); return JSValueMakeUndefined(ctx); }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->task = TASK_GET_SERVICE;
    task->class_name = svc_name;
    task->callback = cb;
    launch_task(task);
    return JSValueMakeUndefined(ctx);
}

/* env.jni.release(handle) — sync, no JNI work */
static JSValueRef js_jni_release(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    int h = (int)JSValueToNumber(ctx, args[0], NULL);

    JNIEnv* env;
    int attached = 0;
    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        attached = 1;
    }
    handle_free(env, h);
    if (attached) (*g_vm)->DetachCurrentThread(g_vm);
    return JSValueMakeUndefined(ctx);
}

/* env.jni.getActivity() — sync, returns cached handle */
static JSValueRef js_jni_getActivity(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (!g_activity) return JSValueMakeNumber(ctx, -1);

    /* Find existing handle */
    for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) {
        if (g_handles[i].ref == g_activity) return JSValueMakeNumber(ctx, i);
    }

    /* Allocate new handle */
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
    return JSValueMakeNumber(ctx, h);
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
        jobject gref = (*env)->NewGlobalRef(env, arr);
        (*env)->DeleteLocalRef(env, arr);
        int h = handle_alloc_global(gref, HANDLE_OBJECT);
        if (h < 0) (*env)->DeleteGlobalRef(env, gref);
        r.type = RESULT_HANDLE;
        r.value.handle = h;
    }

    (*g_vm)->DetachCurrentThread(g_vm);
    push_result(r);
    free_task(task);
    return NULL;
}

static JSValueRef js_jni_newArray(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 3) return JSValueMakeUndefined(ctx);

    char* type = js_to_cstring(ctx, args[0]);
    int length = (int)JSValueToNumber(ctx, args[1], NULL);
    if (!type || length < 0) { free(type); return JSValueMakeUndefined(ctx); }

    JSObjectRef cb = extract_callback(ctx, args, argc, 2);
    if (!cb) { free(type); return JSValueMakeUndefined(ctx); }

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->class_name = type;
    task->obj_handle = length;
    task->callback = cb;

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, array_worker, task);
    pthread_attr_destroy(&attr);
    return JSValueMakeUndefined(ctx);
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

static JSValueRef js_jni_setElement(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 3) return JSValueMakeUndefined(ctx);

    int arr_h = (int)JSValueToNumber(ctx, args[0], NULL);
    int index = (int)JSValueToNumber(ctx, args[1], NULL);
    JSValueRef val = args[2];

    int cb_idx = 3;
    /* Determine value type from sig hint (4th arg) or auto-detect */
    char* type_hint = NULL;
    if (argc >= 4 && JSValueIsString(ctx, args[3])) {
        type_hint = js_to_cstring(ctx, args[3]);
        cb_idx = 4;
    }

    JSObjectRef cb = extract_callback(ctx, args, argc, cb_idx);

    WorkTask* task = calloc(1, sizeof(WorkTask));
    task->obj_handle = arr_h;
    task->arg_count = 2;
    task->args[0].type = SARG_INT;
    task->args[0].i = index;
    task->callback = cb;

    /* Serialize value */
    if (JSValueIsBoolean(ctx, val)) {
        task->args[1].type = SARG_BOOL;
        task->args[1].z = JSValueToBoolean(ctx, val) ? JNI_TRUE : JNI_FALSE;
    } else if (JSValueIsString(ctx, val)) {
        task->args[1].type = SARG_STRING;
        task->args[1].s = js_to_cstring(ctx, val);
    } else if (JSValueIsNull(ctx, val) || JSValueIsUndefined(ctx, val)) {
        task->args[1].type = SARG_NULL;
    } else if (JSValueIsNumber(ctx, val)) {
        double n = JSValueToNumber(ctx, val, NULL);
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
    return JSValueMakeUndefined(ctx);
}

/* env.jni.getArrayLength(arrayHandle) — sync, just reads length */
static JSValueRef js_jni_getArrayLength(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeNumber(ctx, -1);
    int h = (int)JSValueToNumber(ctx, args[0], NULL);
    jarray arr = (jarray)handle_get(h);
    if (!arr) return JSValueMakeNumber(ctx, -1);

    JNIEnv* env;
    int att = 0;
    if ((*g_vm)->GetEnv(g_vm, (void**)&env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
        att = 1;
    }
    jsize len = (*env)->GetArrayLength(env, arr);
    if (att) (*g_vm)->DetachCurrentThread(g_vm);
    return JSValueMakeNumber(ctx, len);
}

/* ---- Public API ---- */

/* Store JSContextRef for pump — set during register, used in pump */
static JSContextRef g_ctx = NULL;

/* ---- IME callbacks (called from Java InputConnection) ----
 *
 * The Java VibeNativeActivity holds an invisible View whose InputConnection
 * forwards commit/backspace/key events here via RegisterNatives. We append
 * committed text into the current frame's InputState.text, or stash a
 * pending backspace count, and flag needs_render so the next tick draws.
 */

static InputState* g_ime_input = NULL;
static int* g_ime_needs_render = NULL;

void jni_bridge_set_input(InputState* input, int* needs_render) {
    g_ime_input = input;
    g_ime_needs_render = needs_render;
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

static void JNICALL ime_on_commit(JNIEnv* env, jclass cls, jstring text) {
    (void)cls;
    if (!text) return;
    const char* utf = (*env)->GetStringUTFChars(env, text, NULL);
    if (utf) {
        ime_append_text(utf);
        (*env)->ReleaseStringUTFChars(env, text, utf);
    }
}

static void JNICALL ime_on_backspace(JNIEnv* env, jclass cls, jint count) {
    (void)env; (void)cls;
    if (!g_ime_input || count <= 0) return;
    /* Surface as a single Backspace key per frame. Widgets that consume
     * env.input.key === "Backspace" will see it; the count is ignored for v1
     * since per-frame input is one-key-at-a-time. */
    g_ime_input->key = "Backspace";
    g_ime_input->key_code = 67;  /* AKEYCODE_DEL */
    if (g_ime_needs_render) *g_ime_needs_render = 1;
}

static void JNICALL ime_on_key(JNIEnv* env, jclass cls, jint keycode) {
    (void)env; (void)cls;
    if (!g_ime_input) return;
    const char* name = keycode_to_string(keycode);
    if (name) {
        g_ime_input->key = name;
        g_ime_input->key_code = keycode;
        if (g_ime_needs_render) *g_ime_needs_render = 1;
    }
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
    };
    if ((*env)->RegisterNatives(env, cls, methods, 3) < 0) {
        LOGE("RegisterNatives for VibeNativeActivity failed");
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
    } else {
        LOGI("IME native callbacks registered");
    }
    (*env)->DeleteLocalRef(env, cls);
}

static void call_activity_void(const char* method_name) {
    if (!g_vm || !g_activity) return;
    int attached = 0;
    JNIEnv* env = jni_bridge_get_env(&attached);
    if (!env) return;
    jclass cls = (*env)->GetObjectClass(env, g_activity);
    jmethodID m = (*env)->GetMethodID(env, cls, method_name, "()V");
    if (m) {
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
}

void jni_bridge_show_keyboard(void) { call_activity_void("showSoftInput"); }
void jni_bridge_hide_keyboard(void) { call_activity_void("hideSoftInput"); }

void jni_bridge_init(struct android_app* app) {
    if (!app || !app->activity) return;

    g_vm = app->activity->vm;
    memset(g_handles, 0, sizeof(g_handles));
    g_pending_count = 0;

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

    LOGI("JNI bridge initialized (async, max %d handles)", JNI_BRIDGE_MAX_HANDLES);
}

void jni_bridge_destroy(void) {
    if (!g_vm) return;

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);

    /* Free pending results */
    pthread_mutex_lock(&g_mutex);
    for (int i = 0; i < g_pending_count; i++) {
        free(g_pending[i].error);
        if (g_pending[i].type == RESULT_STRING) free(g_pending[i].value.sval);
        if (g_pending[i].callback && g_ctx) {
            JSValueUnprotect(g_ctx, g_pending[i].callback);
        }
    }
    g_pending_count = 0;
    pthread_mutex_unlock(&g_mutex);

    for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) {
        handle_free(env, i);
    }

    if (g_activity) {
        (*env)->DeleteGlobalRef(env, g_activity);
        g_activity = NULL;
    }

    g_ctx = NULL;
    g_vm = NULL;
    LOGI("JNI bridge destroyed");
}

int jni_bridge_pump(void) {
    if (!g_ctx) return 0;

    PendingResult batch[MAX_PENDING];
    int count = 0;

    pthread_mutex_lock(&g_mutex);
    count = g_pending_count;
    if (count > 0) {
        memcpy(batch, g_pending, count * sizeof(PendingResult));
        g_pending_count = 0;
    }
    pthread_mutex_unlock(&g_mutex);

    JSContextRef ctx = g_ctx;

    for (int i = 0; i < count; i++) {
        PendingResult* r = &batch[i];
        if (!r->callback) {
            free(r->error);
            if (r->type == RESULT_STRING) free(r->value.sval);
            continue;
        }

        JSValueRef err_val = JSValueMakeNull(ctx);
        JSValueRef result_val = JSValueMakeUndefined(ctx);

        if (r->error) {
            JSStringRef s = JSStringCreateWithUTF8CString(r->error);
            err_val = JSValueMakeString(ctx, s);
            JSStringRelease(s);
            free(r->error);
        } else {
            switch (r->type) {
                case RESULT_HANDLE:
                    result_val = JSValueMakeNumber(ctx, r->value.handle);
                    break;
                case RESULT_INT:
                    result_val = JSValueMakeNumber(ctx, r->value.ival);
                    break;
                case RESULT_DOUBLE:
                    result_val = JSValueMakeNumber(ctx, r->value.dval);
                    break;
                case RESULT_BOOL:
                    result_val = JSValueMakeBoolean(ctx, r->value.bval);
                    break;
                case RESULT_STRING: {
                    JSStringRef s = JSStringCreateWithUTF8CString(r->value.sval ? r->value.sval : "");
                    result_val = JSValueMakeString(ctx, s);
                    JSStringRelease(s);
                    free(r->value.sval);
                    break;
                }
                case RESULT_VOID:
                    result_val = JSValueMakeUndefined(ctx);
                    break;
                case RESULT_ERROR:
                    break; /* handled above */
            }
        }

        JSValueRef call_args[2] = { err_val, result_val };
        JSValueRef call_exc = NULL;
        JSObjectCallAsFunction(ctx, r->callback, NULL, 2, call_args, &call_exc);
        if (call_exc) {
            char* err = js_to_cstring(ctx, call_exc);
            LOGE("JNI callback error: %s", err ? err : "?");
            free(err);
        }

        JSValueUnprotect(ctx, r->callback);
    }

    return count;
}

/* ---- Sync C helpers for jsc_bridge.c ---- */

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

void jni_bridge_register(JSContextRef ctx, JSObjectRef env) {
    g_ctx = ctx;

    JSObjectRef jni = JSObjectMake(ctx, NULL, NULL);

    reg_func(ctx, jni, "findClass", js_jni_findClass);
    reg_func(ctx, jni, "newObject", js_jni_newObject);
    reg_func(ctx, jni, "call", js_jni_call);
    reg_func(ctx, jni, "callStatic", js_jni_callStatic);
    reg_func(ctx, jni, "getField", js_jni_getField);
    reg_func(ctx, jni, "getStaticField", js_jni_getStaticField);
    reg_func(ctx, jni, "release", js_jni_release);
    reg_func(ctx, jni, "getActivity", js_jni_getActivity);
    reg_func(ctx, jni, "getService", js_jni_getService);
    reg_func(ctx, jni, "newArray", js_jni_newArray);
    reg_func(ctx, jni, "setElement", js_jni_setElement);
    reg_func(ctx, jni, "getArrayLength", js_jni_getArrayLength);

    set_prop(ctx, jni, "HANDLE_MAX", JSValueMakeNumber(ctx, JNI_BRIDGE_MAX_HANDLES));

    set_prop(ctx, env, "jni", jni);
}
