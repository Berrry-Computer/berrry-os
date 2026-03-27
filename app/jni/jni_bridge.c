/*
 * jni_bridge.c — Universal JS-to-JNI bridge
 *
 * Lets JS widget code call arbitrary Java methods without C wrappers.
 * Objects are tracked via integer handles (global refs) in a fixed table.
 *
 * JS API:
 *   env.jni.findClass("android/os/VibrationEffect") → handle
 *   env.jni.newObject(classHandle, "()V", []) → handle
 *   env.jni.call(objHandle, "methodName", "(I)V", [42])
 *   env.jni.callStatic("android/os/VibrationEffect", "createOneShot", "(JI)Landroid/os/VibrationEffect;", [100, -1]) → handle
 *   env.jni.getField(objHandle, "fieldName", "I") → value
 *   env.jni.getStaticField("java/lang/Integer", "MAX_VALUE", "I") → value
 *   env.jni.release(handle)
 *   env.jni.getActivity() → handle
 *   env.jni.getService("vibrator") → handle
 */

#include "jni_bridge.h"
#include <android/log.h>
#include <stdlib.h>
#include <string.h>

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
static jobject g_activity = NULL;  /* global ref */
static Handle g_handles[JNI_BRIDGE_MAX_HANDLES];

/* ---- JNI env helper ---- */

typedef struct { JNIEnv* env; int attached; } JniThread;

static JniThread jni_attach(void) {
    JniThread t = {NULL, 0};
    if ((*g_vm)->GetEnv(g_vm, (void**)&t.env, JNI_VERSION_1_6) != JNI_OK) {
        (*g_vm)->AttachCurrentThread(g_vm, &t.env, NULL);
        t.attached = 1;
    }
    return t;
}

static void jni_detach(JniThread* t) {
    if (t->attached) (*g_vm)->DetachCurrentThread(g_vm);
}

/* ---- Handle operations ---- */

static int handle_alloc(JNIEnv* env, jobject local, HandleType type) {
    if (!local) return -1;
    for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) {
        if (g_handles[i].type == HANDLE_NONE) {
            g_handles[i].ref = (*env)->NewGlobalRef(env, local);
            g_handles[i].type = type;
            (*env)->DeleteLocalRef(env, local);
            return i;
        }
    }
    LOGE("Handle table full!");
    (*env)->DeleteLocalRef(env, local);
    return -1;
}

static jobject handle_get(int h) {
    if (h < 1 || h >= JNI_BRIDGE_MAX_HANDLES) return NULL;
    return g_handles[h].ref;
}

static HandleType handle_type(int h) {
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

/* ---- Exception → JS error ---- */

static int check_exception(JNIEnv* env, JSContextRef ctx, JSValueRef* exc) {
    if (!(*env)->ExceptionCheck(env)) return 0;

    jthrowable ex = (*env)->ExceptionOccurred(env);
    (*env)->ExceptionClear(env);

    const char* msg = "JNI exception";
    jstring jmsg = NULL;

    if (ex) {
        jclass cls = (*env)->GetObjectClass(env, ex);
        jmethodID getMessage = (*env)->GetMethodID(env, cls, "getMessage",
            "()Ljava/lang/String;");
        jmsg = (jstring)(*env)->CallObjectMethod(env, ex, getMessage);
        (*env)->DeleteLocalRef(env, cls);
    }

    if (jmsg) {
        const char* chars = (*env)->GetStringUTFChars(env, jmsg, NULL);
        if (chars) {
            LOGE("JNI exception: %s", chars);
            if (exc) {
                JSStringRef s = JSStringCreateWithUTF8CString(chars);
                *exc = JSValueMakeString(ctx, s);
                JSStringRelease(s);
            }
            (*env)->ReleaseStringUTFChars(env, jmsg, chars);
        }
        (*env)->DeleteLocalRef(env, jmsg);
    } else {
        LOGE("JNI exception (no message)");
        if (exc) {
            JSStringRef s = JSStringCreateWithUTF8CString(msg);
            *exc = JSValueMakeString(ctx, s);
            JSStringRelease(s);
        }
    }

    if (ex) (*env)->DeleteLocalRef(env, ex);
    return 1;
}

/* ---- Signature parser ---- */

/*
 * Parse JNI signature like "(IJLjava/lang/String;Z)Landroid/os/Foo;"
 * Stores simplified type per arg: I,J,F,D,Z,B,C,S,L (object), [ (array)
 * Also stores full class names for L-type args to distinguish String.
 */

#define MAX_ARGS 32

typedef struct {
    char types[MAX_ARGS];          /* simplified type code */
    char class_names[MAX_ARGS][128]; /* for L-types: "java/lang/String" etc */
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
                p.types[i] = *s;
                s++;
                break;
            case 'L': {
                p.types[i] = 'L';
                s++; /* skip L */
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
                /* skip element type */
                if (*s == 'L') {
                    const char* semi = strchr(s, ';');
                    if (semi) s = semi + 1;
                } else if (*s) {
                    s++;
                }
                break;
            default:
                s++;
                break;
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

/* ---- JS helper: extract C string from JSValue ---- */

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

/* ---- Marshal JS args → jvalue array ---- */

static int marshal_args(JSContextRef ctx, JNIEnv* env, JSObjectRef js_array,
                        ParsedSig* sig, jvalue* out, JSValueRef* exc) {
    for (int i = 0; i < sig->count; i++) {
        JSValueRef arg = JSObjectGetPropertyAtIndex(ctx, js_array, i, NULL);
        if (!arg) arg = JSValueMakeUndefined(ctx);

        switch (sig->types[i]) {
            case 'Z':
                out[i].z = JSValueToBoolean(ctx, arg) ? JNI_TRUE : JNI_FALSE;
                break;
            case 'B':
                out[i].b = (jbyte)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'C':
                out[i].c = (jchar)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'S':
                out[i].s = (jshort)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'I':
                out[i].i = (jint)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'J':
                out[i].j = (jlong)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'F':
                out[i].f = (jfloat)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'D':
                out[i].d = (jdouble)JSValueToNumber(ctx, arg, NULL);
                break;
            case 'L':
                if (JSValueIsNull(ctx, arg) || JSValueIsUndefined(ctx, arg)) {
                    out[i].l = NULL;
                } else if (JSValueIsString(ctx, arg)) {
                    /* Auto-convert JS string → Java String */
                    char* s = js_to_cstring(ctx, arg);
                    out[i].l = s ? (*env)->NewStringUTF(env, s) : NULL;
                    free(s);
                } else if (JSValueIsNumber(ctx, arg)) {
                    /* Number = handle reference */
                    int h = (int)JSValueToNumber(ctx, arg, NULL);
                    out[i].l = handle_get(h);
                } else if (JSValueIsBoolean(ctx, arg)) {
                    /* Boolean passed where object expected — box it */
                    jclass cls = (*env)->FindClass(env, "java/lang/Boolean");
                    jmethodID valueOf = (*env)->GetStaticMethodID(env, cls, "valueOf",
                        "(Z)Ljava/lang/Boolean;");
                    out[i].l = (*env)->CallStaticObjectMethod(env, cls, valueOf,
                        JSValueToBoolean(ctx, arg) ? JNI_TRUE : JNI_FALSE);
                    (*env)->DeleteLocalRef(env, cls);
                } else {
                    out[i].l = NULL;
                }
                break;
            case '[':
                /* Array args: pass as handle */
                if (JSValueIsNumber(ctx, arg)) {
                    int h = (int)JSValueToNumber(ctx, arg, NULL);
                    out[i].l = handle_get(h);
                } else {
                    out[i].l = NULL;
                }
                break;
            default:
                out[i].i = 0;
                break;
        }
    }
    return 0;
}

/* Clean up any Java Strings we created during marshalling */
static void cleanup_args(JNIEnv* env, ParsedSig* sig, jvalue* args,
                         JSContextRef ctx, JSObjectRef js_array) {
    for (int i = 0; i < sig->count; i++) {
        if (sig->types[i] == 'L' && args[i].l) {
            JSValueRef arg = JSObjectGetPropertyAtIndex(ctx, js_array, i, NULL);
            if (arg && JSValueIsString(ctx, arg)) {
                /* This was a NewStringUTF we created */
                (*env)->DeleteLocalRef(env, args[i].l);
            }
        }
    }
}

/* ---- Marshal Java return → JSValue ---- */

static JSValueRef marshal_return(JSContextRef ctx, JNIEnv* env, char ret_type,
                                 const char* ret_class, jobject obj_ret) {
    switch (ret_type) {
        case 'V': return JSValueMakeUndefined(ctx);
        case 'Z': return JSValueMakeBoolean(ctx, (int)(intptr_t)obj_ret);
        case 'B': case 'C': case 'S': case 'I':
            return JSValueMakeNumber(ctx, (double)(int)(intptr_t)obj_ret);
        case 'J': return JSValueMakeNumber(ctx, (double)(long)(intptr_t)obj_ret);
        case 'F': {
            /* float bits were stored in int */
            union { jint i; jfloat f; } u;
            u.i = (jint)(intptr_t)obj_ret;
            return JSValueMakeNumber(ctx, u.f);
        }
        case 'D': {
            union { jlong l; jdouble d; } u;
            u.l = (jlong)(intptr_t)obj_ret;
            return JSValueMakeNumber(ctx, u.d);
        }
        case 'L':
            if (!obj_ret) return JSValueMakeNull(ctx);
            /* If it's a String, convert to JS string */
            if (ret_class[0] && strcmp(ret_class, "java/lang/String") == 0) {
                const char* chars = (*env)->GetStringUTFChars(env, (jstring)obj_ret, NULL);
                JSStringRef s = JSStringCreateWithUTF8CString(chars ? chars : "");
                JSValueRef val = JSValueMakeString(ctx, s);
                JSStringRelease(s);
                if (chars) (*env)->ReleaseStringUTFChars(env, (jstring)obj_ret, chars);
                (*env)->DeleteLocalRef(env, obj_ret);
                return val;
            }
            /* Check if it's actually a String even if sig didn't say so */
            {
                jclass str_class = (*env)->FindClass(env, "java/lang/String");
                if ((*env)->IsInstanceOf(env, obj_ret, str_class)) {
                    const char* chars = (*env)->GetStringUTFChars(env, (jstring)obj_ret, NULL);
                    JSStringRef s = JSStringCreateWithUTF8CString(chars ? chars : "");
                    JSValueRef val = JSValueMakeString(ctx, s);
                    JSStringRelease(s);
                    if (chars) (*env)->ReleaseStringUTFChars(env, (jstring)obj_ret, chars);
                    (*env)->DeleteLocalRef(env, str_class);
                    (*env)->DeleteLocalRef(env, obj_ret);
                    return val;
                }
                (*env)->DeleteLocalRef(env, str_class);
            }
            /* Check boxed primitives */
            {
                jclass int_class = (*env)->FindClass(env, "java/lang/Integer");
                if ((*env)->IsInstanceOf(env, obj_ret, int_class)) {
                    jmethodID intValue = (*env)->GetMethodID(env, int_class, "intValue", "()I");
                    jint val = (*env)->CallIntMethod(env, obj_ret, intValue);
                    (*env)->DeleteLocalRef(env, int_class);
                    (*env)->DeleteLocalRef(env, obj_ret);
                    return JSValueMakeNumber(ctx, val);
                }
                (*env)->DeleteLocalRef(env, int_class);

                jclass bool_class = (*env)->FindClass(env, "java/lang/Boolean");
                if ((*env)->IsInstanceOf(env, obj_ret, bool_class)) {
                    jmethodID boolValue = (*env)->GetMethodID(env, bool_class, "booleanValue", "()Z");
                    jboolean val = (*env)->CallBooleanMethod(env, obj_ret, boolValue);
                    (*env)->DeleteLocalRef(env, bool_class);
                    (*env)->DeleteLocalRef(env, obj_ret);
                    return JSValueMakeBoolean(ctx, val);
                }
                (*env)->DeleteLocalRef(env, bool_class);

                jclass long_class = (*env)->FindClass(env, "java/lang/Long");
                if ((*env)->IsInstanceOf(env, obj_ret, long_class)) {
                    jmethodID longValue = (*env)->GetMethodID(env, long_class, "longValue", "()J");
                    jlong val = (*env)->CallLongMethod(env, obj_ret, longValue);
                    (*env)->DeleteLocalRef(env, long_class);
                    (*env)->DeleteLocalRef(env, obj_ret);
                    return JSValueMakeNumber(ctx, (double)val);
                }
                (*env)->DeleteLocalRef(env, long_class);

                jclass dbl_class = (*env)->FindClass(env, "java/lang/Double");
                if ((*env)->IsInstanceOf(env, obj_ret, dbl_class)) {
                    jmethodID dblValue = (*env)->GetMethodID(env, dbl_class, "doubleValue", "()D");
                    jdouble val = (*env)->CallDoubleMethod(env, obj_ret, dblValue);
                    (*env)->DeleteLocalRef(env, dbl_class);
                    (*env)->DeleteLocalRef(env, obj_ret);
                    return JSValueMakeNumber(ctx, val);
                }
                (*env)->DeleteLocalRef(env, dbl_class);
            }
            /* Otherwise, store as handle */
            {
                int h = handle_alloc(env, obj_ret, HANDLE_OBJECT);
                if (h < 0) return JSValueMakeNull(ctx);
                return JSValueMakeNumber(ctx, h);
            }
        default:
            return JSValueMakeUndefined(ctx);
    }
}

/* ---- Dispatch call by return type ---- */

static JSValueRef dispatch_call(JSContextRef ctx, JNIEnv* env, jobject obj,
                                jmethodID mid, jvalue* args, ParsedSig* sig,
                                JSValueRef* exc) {
    jobject obj_ret = NULL;

    switch (sig->ret_type) {
        case 'V':
            (*env)->CallVoidMethodA(env, obj, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeUndefined(ctx);
        case 'Z': {
            jboolean r = (*env)->CallBooleanMethodA(env, obj, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeBoolean(ctx, r);
        }
        case 'B': {
            jbyte r = (*env)->CallByteMethodA(env, obj, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'C': {
            jchar r = (*env)->CallCharMethodA(env, obj, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'S': {
            jshort r = (*env)->CallShortMethodA(env, obj, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'I': {
            jint r = (*env)->CallIntMethodA(env, obj, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'J': {
            jlong r = (*env)->CallLongMethodA(env, obj, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, (double)r);
        }
        case 'F': {
            jfloat r = (*env)->CallFloatMethodA(env, obj, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'D': {
            jdouble r = (*env)->CallDoubleMethodA(env, obj, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'L':
            obj_ret = (*env)->CallObjectMethodA(env, obj, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return marshal_return(ctx, env, 'L', sig->ret_class, obj_ret);
        default:
            return JSValueMakeUndefined(ctx);
    }
}

static JSValueRef dispatch_static_call(JSContextRef ctx, JNIEnv* env, jclass cls,
                                       jmethodID mid, jvalue* args, ParsedSig* sig,
                                       JSValueRef* exc) {
    jobject obj_ret = NULL;

    switch (sig->ret_type) {
        case 'V':
            (*env)->CallStaticVoidMethodA(env, cls, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeUndefined(ctx);
        case 'Z': {
            jboolean r = (*env)->CallStaticBooleanMethodA(env, cls, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeBoolean(ctx, r);
        }
        case 'B': {
            jbyte r = (*env)->CallStaticByteMethodA(env, cls, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'C': {
            jchar r = (*env)->CallStaticCharMethodA(env, cls, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'S': {
            jshort r = (*env)->CallStaticShortMethodA(env, cls, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'I': {
            jint r = (*env)->CallStaticIntMethodA(env, cls, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'J': {
            jlong r = (*env)->CallStaticLongMethodA(env, cls, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, (double)r);
        }
        case 'F': {
            jfloat r = (*env)->CallStaticFloatMethodA(env, cls, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'D': {
            jdouble r = (*env)->CallStaticDoubleMethodA(env, cls, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return JSValueMakeNumber(ctx, r);
        }
        case 'L':
            obj_ret = (*env)->CallStaticObjectMethodA(env, cls, mid, args);
            if (check_exception(env, ctx, exc)) return JSValueMakeUndefined(ctx);
            return marshal_return(ctx, env, 'L', sig->ret_class, obj_ret);
        default:
            return JSValueMakeUndefined(ctx);
    }
}

/* ---- JS callback functions ---- */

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

/* env.jni.findClass(className) → handle */
static JSValueRef js_jni_findClass(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeNumber(ctx, -1);

    char* name = js_to_cstring(ctx, args[0]);
    if (!name) return JSValueMakeNumber(ctx, -1);

    /* Convert dots to slashes: android.os.Foo → android/os/Foo */
    for (char* p = name; *p; p++) {
        if (*p == '.') *p = '/';
    }

    JniThread t = jni_attach();
    (*t.env)->PushLocalFrame(t.env, 16);

    jclass cls = (*t.env)->FindClass(t.env, name);
    int h = -1;
    if (check_exception(t.env, ctx, exc) || !cls) {
        LOGE("findClass failed: %s", name);
    } else {
        h = handle_alloc(t.env, cls, HANDLE_CLASS);
    }

    (*t.env)->PopLocalFrame(t.env, NULL);
    jni_detach(&t);
    free(name);
    return JSValueMakeNumber(ctx, h);
}

/* env.jni.newObject(classHandle, sig, argsArray) → handle */
static JSValueRef js_jni_newObject(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 2) return JSValueMakeNumber(ctx, -1);

    int cls_h = (int)JSValueToNumber(ctx, args[0], NULL);
    jclass cls = (jclass)handle_get(cls_h);
    if (!cls || handle_type(cls_h) != HANDLE_CLASS) return JSValueMakeNumber(ctx, -1);

    char* sig = js_to_cstring(ctx, args[1]);
    if (!sig) return JSValueMakeNumber(ctx, -1);

    ParsedSig ps = parse_sig(sig);

    JSObjectRef js_args = NULL;
    if (argc >= 3 && JSValueIsObject(ctx, args[2])) {
        js_args = JSValueToObject(ctx, args[2], NULL);
    }

    JniThread t = jni_attach();
    (*t.env)->PushLocalFrame(t.env, 32);

    jmethodID ctor = (*t.env)->GetMethodID(t.env, cls, "<init>", sig);
    if (check_exception(t.env, ctx, exc) || !ctor) {
        LOGE("GetMethodID <init> failed: %s", sig);
        (*t.env)->PopLocalFrame(t.env, NULL);
        jni_detach(&t);
        free(sig);
        return JSValueMakeNumber(ctx, -1);
    }

    jvalue jargs[MAX_ARGS] = {0};
    if (js_args) marshal_args(ctx, t.env, js_args, &ps, jargs, exc);

    jobject obj = (*t.env)->NewObjectA(t.env, cls, ctor, jargs);
    if (js_args) cleanup_args(t.env, &ps, jargs, ctx, js_args);

    int h = -1;
    if (!check_exception(t.env, ctx, exc) && obj) {
        /* Keep obj alive past PopLocalFrame */
        jobject kept = (*t.env)->NewLocalRef(t.env, obj);
        (*t.env)->PopLocalFrame(t.env, NULL);
        h = handle_alloc(t.env, kept, HANDLE_OBJECT);
    } else {
        (*t.env)->PopLocalFrame(t.env, NULL);
    }

    jni_detach(&t);
    free(sig);
    return JSValueMakeNumber(ctx, h);
}

/* env.jni.call(objHandle, methodName, sig, argsArray) → value */
static JSValueRef js_jni_call(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 3) return JSValueMakeUndefined(ctx);

    int obj_h = (int)JSValueToNumber(ctx, args[0], NULL);
    jobject obj = handle_get(obj_h);
    if (!obj) return JSValueMakeUndefined(ctx);

    char* method_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!method_name || !sig) {
        free(method_name); free(sig);
        return JSValueMakeUndefined(ctx);
    }

    ParsedSig ps = parse_sig(sig);

    JSObjectRef js_args = NULL;
    if (argc >= 4 && JSValueIsObject(ctx, args[3])) {
        js_args = JSValueToObject(ctx, args[3], NULL);
    }

    JniThread t = jni_attach();
    (*t.env)->PushLocalFrame(t.env, 32);

    jclass cls = (*t.env)->GetObjectClass(t.env, obj);
    jmethodID mid = (*t.env)->GetMethodID(t.env, cls, method_name, sig);
    (*t.env)->DeleteLocalRef(t.env, cls);

    if (check_exception(t.env, ctx, exc) || !mid) {
        LOGE("GetMethodID failed: %s %s", method_name, sig);
        (*t.env)->PopLocalFrame(t.env, NULL);
        jni_detach(&t);
        free(method_name); free(sig);
        return JSValueMakeUndefined(ctx);
    }

    jvalue jargs[MAX_ARGS] = {0};
    if (js_args) marshal_args(ctx, t.env, js_args, &ps, jargs, exc);

    JSValueRef result = dispatch_call(ctx, t.env, obj, mid, jargs, &ps, exc);
    if (js_args) cleanup_args(t.env, &ps, jargs, ctx, js_args);

    (*t.env)->PopLocalFrame(t.env, NULL);
    jni_detach(&t);
    free(method_name);
    free(sig);
    return result;
}

/* env.jni.callStatic(className, methodName, sig, argsArray) → value */
static JSValueRef js_jni_callStatic(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 3) return JSValueMakeUndefined(ctx);

    char* class_name = js_to_cstring(ctx, args[0]);
    char* method_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!class_name || !method_name || !sig) {
        free(class_name); free(method_name); free(sig);
        return JSValueMakeUndefined(ctx);
    }

    /* Convert dots to slashes */
    for (char* p = class_name; *p; p++) {
        if (*p == '.') *p = '/';
    }

    ParsedSig ps = parse_sig(sig);

    JSObjectRef js_args = NULL;
    if (argc >= 4 && JSValueIsObject(ctx, args[3])) {
        js_args = JSValueToObject(ctx, args[3], NULL);
    }

    JniThread t = jni_attach();
    (*t.env)->PushLocalFrame(t.env, 32);

    jclass cls = (*t.env)->FindClass(t.env, class_name);
    if (check_exception(t.env, ctx, exc) || !cls) {
        LOGE("FindClass failed: %s", class_name);
        (*t.env)->PopLocalFrame(t.env, NULL);
        jni_detach(&t);
        free(class_name); free(method_name); free(sig);
        return JSValueMakeUndefined(ctx);
    }

    jmethodID mid = (*t.env)->GetStaticMethodID(t.env, cls, method_name, sig);
    if (check_exception(t.env, ctx, exc) || !mid) {
        LOGE("GetStaticMethodID failed: %s.%s %s", class_name, method_name, sig);
        (*t.env)->PopLocalFrame(t.env, NULL);
        jni_detach(&t);
        free(class_name); free(method_name); free(sig);
        return JSValueMakeUndefined(ctx);
    }

    jvalue jargs[MAX_ARGS] = {0};
    if (js_args) marshal_args(ctx, t.env, js_args, &ps, jargs, exc);

    JSValueRef result = dispatch_static_call(ctx, t.env, cls, mid, jargs, &ps, exc);
    if (js_args) cleanup_args(t.env, &ps, jargs, ctx, js_args);

    (*t.env)->PopLocalFrame(t.env, NULL);
    jni_detach(&t);
    free(class_name);
    free(method_name);
    free(sig);
    return result;
}

/* env.jni.getField(objHandle, fieldName, sig) → value */
static JSValueRef js_jni_getField(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 3) return JSValueMakeUndefined(ctx);

    int obj_h = (int)JSValueToNumber(ctx, args[0], NULL);
    jobject obj = handle_get(obj_h);
    if (!obj) return JSValueMakeUndefined(ctx);

    char* field_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!field_name || !sig) {
        free(field_name); free(sig);
        return JSValueMakeUndefined(ctx);
    }

    JniThread t = jni_attach();
    jclass cls = (*t.env)->GetObjectClass(t.env, obj);
    jfieldID fid = (*t.env)->GetFieldID(t.env, cls, field_name, sig);
    (*t.env)->DeleteLocalRef(t.env, cls);

    JSValueRef result = JSValueMakeUndefined(ctx);
    if (!check_exception(t.env, ctx, exc) && fid) {
        switch (sig[0]) {
            case 'Z': result = JSValueMakeBoolean(ctx, (*t.env)->GetBooleanField(t.env, obj, fid)); break;
            case 'B': result = JSValueMakeNumber(ctx, (*t.env)->GetByteField(t.env, obj, fid)); break;
            case 'C': result = JSValueMakeNumber(ctx, (*t.env)->GetCharField(t.env, obj, fid)); break;
            case 'S': result = JSValueMakeNumber(ctx, (*t.env)->GetShortField(t.env, obj, fid)); break;
            case 'I': result = JSValueMakeNumber(ctx, (*t.env)->GetIntField(t.env, obj, fid)); break;
            case 'J': result = JSValueMakeNumber(ctx, (double)(*t.env)->GetLongField(t.env, obj, fid)); break;
            case 'F': result = JSValueMakeNumber(ctx, (*t.env)->GetFloatField(t.env, obj, fid)); break;
            case 'D': result = JSValueMakeNumber(ctx, (*t.env)->GetDoubleField(t.env, obj, fid)); break;
            case 'L': case '[': {
                jobject val = (*t.env)->GetObjectField(t.env, obj, fid);
                /* Parse the class name from sig for marshal_return */
                char ret_class[128] = {0};
                if (sig[0] == 'L') {
                    const char* start = sig + 1;
                    const char* semi = strchr(start, ';');
                    if (semi) {
                        int len = semi - start;
                        if (len >= 128) len = 127;
                        memcpy(ret_class, start, len);
                    }
                }
                result = marshal_return(ctx, t.env, 'L', ret_class, val);
                break;
            }
        }
    }

    jni_detach(&t);
    free(field_name);
    free(sig);
    return result;
}

/* env.jni.getStaticField(className, fieldName, sig) → value */
static JSValueRef js_jni_getStaticField(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 3) return JSValueMakeUndefined(ctx);

    char* class_name = js_to_cstring(ctx, args[0]);
    char* field_name = js_to_cstring(ctx, args[1]);
    char* sig = js_to_cstring(ctx, args[2]);
    if (!class_name || !field_name || !sig) {
        free(class_name); free(field_name); free(sig);
        return JSValueMakeUndefined(ctx);
    }

    for (char* p = class_name; *p; p++) {
        if (*p == '.') *p = '/';
    }

    JniThread t = jni_attach();
    jclass cls = (*t.env)->FindClass(t.env, class_name);
    JSValueRef result = JSValueMakeUndefined(ctx);

    if (!check_exception(t.env, ctx, exc) && cls) {
        jfieldID fid = (*t.env)->GetStaticFieldID(t.env, cls, field_name, sig);
        if (!check_exception(t.env, ctx, exc) && fid) {
            switch (sig[0]) {
                case 'Z': result = JSValueMakeBoolean(ctx, (*t.env)->GetStaticBooleanField(t.env, cls, fid)); break;
                case 'B': result = JSValueMakeNumber(ctx, (*t.env)->GetStaticByteField(t.env, cls, fid)); break;
                case 'C': result = JSValueMakeNumber(ctx, (*t.env)->GetStaticCharField(t.env, cls, fid)); break;
                case 'S': result = JSValueMakeNumber(ctx, (*t.env)->GetStaticShortField(t.env, cls, fid)); break;
                case 'I': result = JSValueMakeNumber(ctx, (*t.env)->GetStaticIntField(t.env, cls, fid)); break;
                case 'J': result = JSValueMakeNumber(ctx, (double)(*t.env)->GetStaticLongField(t.env, cls, fid)); break;
                case 'F': result = JSValueMakeNumber(ctx, (*t.env)->GetStaticFloatField(t.env, cls, fid)); break;
                case 'D': result = JSValueMakeNumber(ctx, (*t.env)->GetStaticDoubleField(t.env, cls, fid)); break;
                case 'L': case '[': {
                    jobject val = (*t.env)->GetStaticObjectField(t.env, cls, fid);
                    char ret_class[128] = {0};
                    if (sig[0] == 'L') {
                        const char* start = sig + 1;
                        const char* semi = strchr(start, ';');
                        if (semi) {
                            int len = semi - start;
                            if (len >= 128) len = 127;
                            memcpy(ret_class, start, len);
                        }
                    }
                    result = marshal_return(ctx, t.env, 'L', ret_class, val);
                    break;
                }
            }
        }
        (*t.env)->DeleteLocalRef(t.env, cls);
    }

    jni_detach(&t);
    free(class_name);
    free(field_name);
    free(sig);
    return result;
}

/* env.jni.release(handle) */
static JSValueRef js_jni_release(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1) return JSValueMakeUndefined(ctx);
    int h = (int)JSValueToNumber(ctx, args[0], NULL);

    JniThread t = jni_attach();
    handle_free(t.env, h);
    jni_detach(&t);
    return JSValueMakeUndefined(ctx);
}

/* env.jni.getActivity() → handle */
static JSValueRef js_jni_getActivity(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (!g_activity) return JSValueMakeNumber(ctx, -1);

    /* Find existing handle for activity, or create one */
    for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) {
        if (g_handles[i].ref == g_activity) return JSValueMakeNumber(ctx, i);
    }

    /* Allocate a new handle (make a new global ref) */
    JniThread t = jni_attach();
    jobject local = (*t.env)->NewLocalRef(t.env, g_activity);
    int h = handle_alloc(t.env, local, HANDLE_OBJECT);
    jni_detach(&t);
    return JSValueMakeNumber(ctx, h);
}

/* env.jni.getService(name) → handle */
static JSValueRef js_jni_getService(JSContextRef ctx, JSObjectRef function,
        JSObjectRef thisObject, size_t argc, const JSValueRef args[], JSValueRef* exc) {
    if (argc < 1 || !g_activity) return JSValueMakeNumber(ctx, -1);

    char* svc_name = js_to_cstring(ctx, args[0]);
    if (!svc_name) return JSValueMakeNumber(ctx, -1);

    JniThread t = jni_attach();
    (*t.env)->PushLocalFrame(t.env, 16);

    jclass ctx_class = (*t.env)->GetObjectClass(t.env, g_activity);
    jmethodID getSystemService = (*t.env)->GetMethodID(t.env, ctx_class,
        "getSystemService", "(Ljava/lang/String;)Ljava/lang/Object;");
    (*t.env)->DeleteLocalRef(t.env, ctx_class);

    jstring jname = (*t.env)->NewStringUTF(t.env, svc_name);
    jobject svc = (*t.env)->CallObjectMethod(t.env, g_activity, getSystemService, jname);

    int h = -1;
    if (!check_exception(t.env, ctx, exc) && svc) {
        jobject kept = (*t.env)->NewLocalRef(t.env, svc);
        (*t.env)->PopLocalFrame(t.env, NULL);
        h = handle_alloc(t.env, kept, HANDLE_OBJECT);
    } else {
        (*t.env)->PopLocalFrame(t.env, NULL);
        LOGE("getService failed: %s", svc_name);
    }

    jni_detach(&t);
    free(svc_name);
    return JSValueMakeNumber(ctx, h);
}

/* ---- Public API ---- */

void jni_bridge_init(struct android_app* app) {
    if (!app || !app->activity) return;

    g_vm = app->activity->vm;
    memset(g_handles, 0, sizeof(g_handles));

    JniThread t = jni_attach();
    g_activity = (*t.env)->NewGlobalRef(t.env, app->activity->clazz);
    jni_detach(&t);

    LOGI("JNI bridge initialized (max %d handles)", JNI_BRIDGE_MAX_HANDLES);
}

void jni_bridge_destroy(void) {
    if (!g_vm) return;

    JniThread t = jni_attach();

    for (int i = 1; i < JNI_BRIDGE_MAX_HANDLES; i++) {
        handle_free(t.env, i);
    }

    if (g_activity) {
        (*t.env)->DeleteGlobalRef(t.env, g_activity);
        g_activity = NULL;
    }

    jni_detach(&t);
    g_vm = NULL;

    LOGI("JNI bridge destroyed");
}

void jni_bridge_register(JSContextRef ctx, JSObjectRef env) {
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

    set_prop(ctx, env, "jni", jni);
}
