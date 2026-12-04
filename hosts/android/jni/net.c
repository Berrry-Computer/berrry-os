#include "net.h"
#include "http_check.h"
#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* host_android.c: end the JS thread's idle sleep (host_android.h). */
void android_wake_js(void);

#define TAG "VibeNet"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define MAX_PENDING 16
/* Same ceiling as env.fs.readBytes (engine/fs.c FS_READ_BYTES_MAX): a
 * response past it fails instead of growing the heap without bound. */
#define NET_BODY_MAX (16 * 1024 * 1024)

/* Completed request, waiting to be dispatched on main thread */
typedef struct {
    NetResponse resp;
    net_callback_t cb;
    void *userdata;
} PendingResult;

/* Request params for the worker thread */
typedef struct {
    char *url;
    char *method;
    char *headers;
    char *post_body;
    int binary;
    net_callback_t cb;
    void *userdata;
} RequestParams;

static JavaVM* g_vm = NULL;
static pthread_mutex_t g_mutex = PTHREAD_MUTEX_INITIALIZER;
static PendingResult g_pending[MAX_PENDING];
static int g_pending_count = 0;
static int g_inflight = 0;  /* number of worker threads still running */

void net_init(struct android_app* app) {
    if (!app || !app->activity) return;
    g_vm = app->activity->vm;
    LOGI("Net initialized");
}

static void push_result(NetResponse resp, net_callback_t cb, void *userdata) {
    pthread_mutex_lock(&g_mutex);
    if (g_pending_count < MAX_PENDING) {
        g_pending[g_pending_count].resp = resp;
        g_pending[g_pending_count].cb = cb;
        g_pending[g_pending_count].userdata = userdata;
        g_pending_count++;
    } else {
        LOGE("Pending results overflow, dropping response");
        free(resp.body);
        free(resp.error);
    }
    pthread_mutex_unlock(&g_mutex);
    android_wake_js();
}

/* A pending Java exception: log it, clear it (a JNI call with one pending is
 * undefined behaviour), and report 1. */
static int jexc(JNIEnv *env) {
    if (!(*env)->ExceptionCheck(env)) return 0;
    (*env)->ExceptionDescribe(env);
    (*env)->ExceptionClear(env);
    return 1;
}

static void set_error(NetResponse *resp, const char *msg) {
    resp->status = 0;
    free(resp->error);
    resp->error = strdup(msg);
    free(resp->body);
    resp->body = NULL;
    resp->body_len = 0;
}

/* Read the body as raw bytes: InputStream.read(byte[]) until EOF.
 * HttpURLConnection already inflated a gzip Content-Encoding it asked for. */
static void read_binary(JNIEnv *env, jobject is, NetResponse *resp) {
    jclass is_class = (*env)->GetObjectClass(env, is);
    jmethodID is_read = (*env)->GetMethodID(env, is_class, "read", "([B)I");
    jbyteArray chunk = (*env)->NewByteArray(env, 32768);
    if (jexc(env) || !is_read || !chunk) { set_error(resp, "Network error"); return; }
    size_t cap = 65536, len = 0;
    char *buf = (char *)malloc(cap);
    while (buf) {
        jint n = (*env)->CallIntMethod(env, is, is_read, chunk);
        if (jexc(env)) { free(buf); buf = NULL; set_error(resp, "Network error"); return; }
        if (n < 0) break;
        if (len + (size_t)n > NET_BODY_MAX) {
            free(buf);
            set_error(resp, "Response too large (over 16 MB)");
            return;
        }
        if (len + (size_t)n + 1 > cap) {
            while (len + (size_t)n + 1 > cap) cap *= 2;
            char *grown = (char *)realloc(buf, cap);
            if (!grown) { free(buf); buf = NULL; break; }
            buf = grown;
        }
        (*env)->GetByteArrayRegion(env, chunk, 0, n, (jbyte *)(buf + len));
        len += (size_t)n;
    }
    if (!buf) { set_error(resp, "Out of memory"); return; }
    buf[len] = '\0';
    resp->body = buf;
    resp->body_len = (int)len;
}

/* Read the body as text lines (BufferedReader), joined with '\n'. */
static void read_text(JNIEnv *env, jobject is, NetResponse *resp) {
    jclass isr_class = (*env)->FindClass(env, "java/io/InputStreamReader");
    jclass br_class = (*env)->FindClass(env, "java/io/BufferedReader");
    if (jexc(env) || !isr_class || !br_class) { set_error(resp, "Network error"); return; }
    jmethodID isr_ctor = (*env)->GetMethodID(env, isr_class, "<init>", "(Ljava/io/InputStream;)V");
    jmethodID br_ctor = (*env)->GetMethodID(env, br_class, "<init>", "(Ljava/io/Reader;)V");
    jmethodID br_readLine = (*env)->GetMethodID(env, br_class, "readLine", "()Ljava/lang/String;");
    if (jexc(env)) { set_error(resp, "Network error"); return; }
    jobject isr = (*env)->NewObject(env, isr_class, isr_ctor, is);
    if (jexc(env) || !isr) { set_error(resp, "Network error"); return; }
    jobject br = (*env)->NewObject(env, br_class, br_ctor, isr);
    if (jexc(env) || !br) { set_error(resp, "Network error"); return; }

    size_t cap = 65536, len = 0;
    char *buf = (char *)malloc(cap);
    while (buf) {
        jstring line = (jstring)(*env)->CallObjectMethod(env, br, br_readLine);
        if (jexc(env)) { free(buf); set_error(resp, "Network error"); return; }
        if (!line) break;
        /* Modified UTF-8, as the old StringBuilder path produced. */
        jsize n = (*env)->GetStringUTFLength(env, line);
        if (len + (size_t)n + 1 > NET_BODY_MAX) {
            (*env)->DeleteLocalRef(env, line);
            free(buf);
            set_error(resp, "Response too large (over 16 MB)");
            return;
        }
        if (len + (size_t)n + 2 > cap) {
            while (len + (size_t)n + 2 > cap) cap *= 2;
            char *grown = (char *)realloc(buf, cap);
            if (!grown) { free(buf); buf = NULL; (*env)->DeleteLocalRef(env, line); break; }
            buf = grown;
        }
        const char *chars = (*env)->GetStringUTFChars(env, line, NULL);
        if (chars) {
            memcpy(buf + len, chars, (size_t)n);
            len += (size_t)n;
            (*env)->ReleaseStringUTFChars(env, line, chars);
        }
        buf[len++] = '\n';
        (*env)->DeleteLocalRef(env, line);
    }
    if (!buf) { set_error(resp, "Out of memory"); return; }
    buf[len] = '\0';
    resp->body = buf;
    resp->body_len = (int)strlen(buf);
}

static void do_request(JNIEnv *env, RequestParams *params, NetResponse *resp) {
    /* Defense in depth: js_env_http (engine/env.c) already refused these;
     * HttpURLConnection would otherwise open file:, jar:, ftp: URLs too. */
    const char *why = berrry_http_check(params->url, params->method, NULL, NULL, 0);
    if (why) { set_error(resp, why); return; }

    /* URL url = new URL(urlStr) */
    jclass url_class = (*env)->FindClass(env, "java/net/URL");
    if (jexc(env) || !url_class) { set_error(resp, "Invalid URL"); return; }
    jmethodID url_ctor = (*env)->GetMethodID(env, url_class, "<init>", "(Ljava/lang/String;)V");
    jstring jurl = (*env)->NewStringUTF(env, params->url);
    if (jexc(env) || !jurl) { set_error(resp, "Invalid URL"); return; }
    jobject url_obj = (*env)->NewObject(env, url_class, url_ctor, jurl);
    if (jexc(env) || !url_obj) { set_error(resp, "Invalid URL"); return; }

    /* HttpURLConnection conn = (HttpURLConnection) url.openConnection() */
    jmethodID openConn = (*env)->GetMethodID(env, url_class, "openConnection",
        "()Ljava/net/URLConnection;");
    jobject conn = (*env)->CallObjectMethod(env, url_obj, openConn);
    if (jexc(env) || !conn) { set_error(resp, "Connection failed"); return; }
    jclass conn_class = (*env)->GetObjectClass(env, conn);

    /* conn.setRequestMethod(method) */
    jmethodID setMethod = (*env)->GetMethodID(env, conn_class, "setRequestMethod",
        "(Ljava/lang/String;)V");
    jstring jmethod = (*env)->NewStringUTF(env, params->method ? params->method : "GET");
    if (jexc(env)) { set_error(resp, "Bad method"); return; }
    (*env)->CallVoidMethod(env, conn, setMethod, jmethod);
    if (jexc(env)) { set_error(resp, "Bad method"); return; }

    /* conn.setConnectTimeout(10000); conn.setReadTimeout(10000) */
    jmethodID setConnTimeout = (*env)->GetMethodID(env, conn_class, "setConnectTimeout", "(I)V");
    jmethodID setReadTimeout = (*env)->GetMethodID(env, conn_class, "setReadTimeout", "(I)V");
    if (jexc(env)) { set_error(resp, "Connection failed"); return; }
    (*env)->CallVoidMethod(env, conn, setConnTimeout, 10000);
    if (jexc(env)) { set_error(resp, "Connection failed"); return; }
    (*env)->CallVoidMethod(env, conn, setReadTimeout, 10000);
    if (jexc(env)) { set_error(resp, "Connection failed"); return; }

    /* Set headers ("Key: Val\n" lines). strtok_r: this runs on one worker
     * thread per request, and strtok's hidden state is shared by all. */
    if (params->headers && params->headers[0]) {
        jmethodID setHeader = (*env)->GetMethodID(env, conn_class, "setRequestProperty",
            "(Ljava/lang/String;Ljava/lang/String;)V");
        if (jexc(env)) { set_error(resp, "Bad header"); return; }
        char *headers_copy = strdup(params->headers);
        char *save = NULL;
        for (char *line = headers_copy ? strtok_r(headers_copy, "\n", &save) : NULL; line;
             line = strtok_r(NULL, "\n", &save)) {
            char *colon = strchr(line, ':');
            if (!colon) continue;
            *colon = '\0';
            char *val = colon + 1;
            while (*val == ' ') val++;
            jstring jkey = (*env)->NewStringUTF(env, line);
            jstring jval = (*env)->NewStringUTF(env, val);
            if (!jexc(env) && jkey && jval) {
                (*env)->CallVoidMethod(env, conn, setHeader, jkey, jval);
                jexc(env);
            }
            if (jkey) (*env)->DeleteLocalRef(env, jkey);
            if (jval) (*env)->DeleteLocalRef(env, jval);
        }
        free(headers_copy);
    }

    /* Write POST body if present */
    if (params->post_body && params->post_body[0]) {
        jmethodID setDoOutput = (*env)->GetMethodID(env, conn_class, "setDoOutput", "(Z)V");
        (*env)->CallVoidMethod(env, conn, setDoOutput, JNI_TRUE);
        if (jexc(env)) { set_error(resp, "Network error"); return; }

        jmethodID getOS = (*env)->GetMethodID(env, conn_class, "getOutputStream",
            "()Ljava/io/OutputStream;");
        jobject os = (*env)->CallObjectMethod(env, conn, getOS);
        if (jexc(env) || !os) { set_error(resp, "Network error"); return; }
        jclass os_class = (*env)->GetObjectClass(env, os);
        jmethodID os_write = (*env)->GetMethodID(env, os_class, "write", "([B)V");
        jmethodID os_close = (*env)->GetMethodID(env, os_class, "close", "()V");
        int body_len = (int)strlen(params->post_body);
        jbyteArray jbody = (*env)->NewByteArray(env, body_len);
        if (jexc(env) || !jbody) { set_error(resp, "Network error"); return; }
        (*env)->SetByteArrayRegion(env, jbody, 0, body_len, (const jbyte*)params->post_body);
        (*env)->CallVoidMethod(env, os, os_write, jbody);
        if (jexc(env)) { set_error(resp, "Network error"); return; }
        (*env)->CallVoidMethod(env, os, os_close);
        if (jexc(env)) { set_error(resp, "Network error"); return; }
    }

    /* Get response code */
    jmethodID getCode = (*env)->GetMethodID(env, conn_class, "getResponseCode", "()I");
    resp->status = (*env)->CallIntMethod(env, conn, getCode);
    if (jexc(env)) { set_error(resp, "Network error"); return; }

    /* Body: the input stream, or the error stream for a 4xx/5xx. */
    jmethodID getIS = (*env)->GetMethodID(env, conn_class, "getInputStream",
        "()Ljava/io/InputStream;");
    jobject is = (*env)->CallObjectMethod(env, conn, getIS);
    if ((*env)->ExceptionCheck(env) || !is) {
        (*env)->ExceptionClear(env);
        jmethodID getES = (*env)->GetMethodID(env, conn_class, "getErrorStream",
            "()Ljava/io/InputStream;");
        is = (*env)->CallObjectMethod(env, conn, getES);
        if (jexc(env)) is = NULL;
    }
    if (!is) return; /* no body (e.g. 204), status stands */

    if (params->binary) read_binary(env, is, resp);
    else read_text(env, is, resp);

    jclass is_class = (*env)->GetObjectClass(env, is);
    jmethodID is_close = (*env)->GetMethodID(env, is_class, "close", "()V");
    if (!jexc(env) && is_close) {
        (*env)->CallVoidMethod(env, is, is_close);
        jexc(env);
    }
}

static void* worker_thread(void* arg) {
    RequestParams* params = (RequestParams*)arg;
    NetResponse resp = {0};

    if (!g_vm) {
        resp.error = strdup("JVM not available");
        push_result(resp, params->cb, params->userdata);
        goto cleanup;
    }

    JNIEnv* env;
    (*g_vm)->AttachCurrentThread(g_vm, &env, NULL);
    /* One local frame for the whole request: every early return in
     * do_request drops its local refs here. */
    if ((*env)->PushLocalFrame(env, 64) == 0) {
        do_request(env, params, &resp);
        jexc(env);
        (*env)->PopLocalFrame(env, NULL);
    } else {
        jexc(env);
        resp.error = strdup("Out of memory");
    }
    (*g_vm)->DetachCurrentThread(g_vm);

    LOGI("HTTP %s %s -> %d (%d bytes)%s%s", params->method ? params->method : "GET",
         params->url, resp.status, resp.body_len,
         resp.error ? " error=" : "", resp.error ? resp.error : "");
    push_result(resp, params->cb, params->userdata);

cleanup:
    free(params->url);
    free(params->method);
    free(params->headers);
    free(params->post_body);
    free(params);

    pthread_mutex_lock(&g_mutex);
    g_inflight--;
    pthread_mutex_unlock(&g_mutex);

    return NULL;
}

void net_request(const char *url, const char *method,
                 const char *headers, const char *post_body,
                 int binary,
                 net_callback_t cb, void *userdata) {
    RequestParams* params = (RequestParams*)calloc(1, sizeof(RequestParams));
    params->url = strdup(url);
    params->method = strdup(method ? method : "GET");
    params->headers = headers ? strdup(headers) : NULL;
    params->post_body = post_body ? strdup(post_body) : NULL;
    params->binary = binary;
    params->cb = cb;
    params->userdata = userdata;

    pthread_mutex_lock(&g_mutex);
    g_inflight++;
    pthread_mutex_unlock(&g_mutex);

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_create(&thread, &attr, worker_thread, params);
    pthread_attr_destroy(&attr);
}

int net_pump(void) {
    PendingResult local[MAX_PENDING];
    int count = 0;

    pthread_mutex_lock(&g_mutex);
    count = g_pending_count;
    if (count > 0) {
        memcpy(local, g_pending, count * sizeof(PendingResult));
        g_pending_count = 0;
    }
    pthread_mutex_unlock(&g_mutex);

    for (int i = 0; i < count; i++) {
        if (local[i].cb) {
            local[i].cb(&local[i].resp, local[i].userdata);
        }
        free(local[i].resp.body);
        free(local[i].resp.error);
    }

    return count;
}

void net_destroy(void) {
    /* Wait for in-flight worker threads to finish (up to 5s) */
    for (int i = 0; i < 50; i++) {
        pthread_mutex_lock(&g_mutex);
        int n = g_inflight;
        pthread_mutex_unlock(&g_mutex);
        if (n <= 0) break;
        LOGI("Waiting for %d in-flight HTTP request(s)...", n);
        usleep(100000); /* 100ms */
    }

    pthread_mutex_lock(&g_mutex);
    if (g_inflight > 0) {
        LOGE("net_destroy: %d threads still in-flight after timeout!", g_inflight);
    }
    for (int i = 0; i < g_pending_count; i++) {
        free(g_pending[i].resp.body);
        free(g_pending[i].resp.error);
    }
    g_pending_count = 0;
    g_inflight = 0;
    pthread_mutex_unlock(&g_mutex);
}
