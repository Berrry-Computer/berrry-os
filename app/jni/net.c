#include "net.h"
#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define TAG "VibeNet"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

#define MAX_PENDING 16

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

    /* URL url = new URL(urlStr) */
    jclass url_class = (*env)->FindClass(env, "java/net/URL");
    jmethodID url_ctor = (*env)->GetMethodID(env, url_class, "<init>", "(Ljava/lang/String;)V");
    jstring jurl = (*env)->NewStringUTF(env, params->url);
    jobject url_obj = (*env)->NewObject(env, url_class, url_ctor, jurl);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        resp.error = strdup("Invalid URL");
        (*env)->DeleteLocalRef(env, jurl);
        (*env)->DeleteLocalRef(env, url_class);
        (*g_vm)->DetachCurrentThread(g_vm);
        push_result(resp, params->cb, params->userdata);
        goto cleanup;
    }

    /* HttpURLConnection conn = (HttpURLConnection) url.openConnection() */
    jmethodID openConn = (*env)->GetMethodID(env, url_class, "openConnection",
        "()Ljava/net/URLConnection;");
    jobject conn = (*env)->CallObjectMethod(env, url_obj, openConn);

    if ((*env)->ExceptionCheck(env) || !conn) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        resp.error = strdup("Connection failed");
        (*env)->DeleteLocalRef(env, url_obj);
        (*env)->DeleteLocalRef(env, jurl);
        (*env)->DeleteLocalRef(env, url_class);
        (*g_vm)->DetachCurrentThread(g_vm);
        push_result(resp, params->cb, params->userdata);
        goto cleanup;
    }

    jclass conn_class = (*env)->GetObjectClass(env, conn);

    /* conn.setRequestMethod(method) */
    jmethodID setMethod = (*env)->GetMethodID(env, conn_class, "setRequestMethod",
        "(Ljava/lang/String;)V");
    jstring jmethod = (*env)->NewStringUTF(env, params->method ? params->method : "GET");
    (*env)->CallVoidMethod(env, conn, setMethod, jmethod);
    (*env)->DeleteLocalRef(env, jmethod);

    /* conn.setConnectTimeout(10000); conn.setReadTimeout(10000) */
    jmethodID setConnTimeout = (*env)->GetMethodID(env, conn_class, "setConnectTimeout", "(I)V");
    jmethodID setReadTimeout = (*env)->GetMethodID(env, conn_class, "setReadTimeout", "(I)V");
    (*env)->CallVoidMethod(env, conn, setConnTimeout, 10000);
    (*env)->CallVoidMethod(env, conn, setReadTimeout, 10000);

    /* Set headers */
    if (params->headers && strlen(params->headers) > 0) {
        jmethodID setHeader = (*env)->GetMethodID(env, conn_class, "setRequestProperty",
            "(Ljava/lang/String;Ljava/lang/String;)V");
        char* headers_copy = strdup(params->headers);
        char* line = strtok(headers_copy, "\n");
        while (line) {
            char* colon = strchr(line, ':');
            if (colon) {
                *colon = '\0';
                char* val = colon + 1;
                while (*val == ' ') val++;
                jstring jkey = (*env)->NewStringUTF(env, line);
                jstring jval = (*env)->NewStringUTF(env, val);
                (*env)->CallVoidMethod(env, conn, setHeader, jkey, jval);
                (*env)->DeleteLocalRef(env, jkey);
                (*env)->DeleteLocalRef(env, jval);
            }
            line = strtok(NULL, "\n");
        }
        free(headers_copy);
    }

    /* Write POST body if present */
    if (params->post_body && strlen(params->post_body) > 0) {
        jmethodID setDoOutput = (*env)->GetMethodID(env, conn_class, "setDoOutput", "(Z)V");
        (*env)->CallVoidMethod(env, conn, setDoOutput, JNI_TRUE);

        jmethodID getOS = (*env)->GetMethodID(env, conn_class, "getOutputStream",
            "()Ljava/io/OutputStream;");
        jobject os = (*env)->CallObjectMethod(env, conn, getOS);
        if (os && !(*env)->ExceptionCheck(env)) {
            jclass os_class = (*env)->GetObjectClass(env, os);
            jmethodID os_write = (*env)->GetMethodID(env, os_class, "write", "([B)V");
            jmethodID os_close = (*env)->GetMethodID(env, os_class, "close", "()V");

            int body_len = strlen(params->post_body);
            jbyteArray jbody = (*env)->NewByteArray(env, body_len);
            (*env)->SetByteArrayRegion(env, jbody, 0, body_len, (const jbyte*)params->post_body);
            (*env)->CallVoidMethod(env, os, os_write, jbody);
            (*env)->CallVoidMethod(env, os, os_close);
            (*env)->DeleteLocalRef(env, jbody);
            (*env)->DeleteLocalRef(env, os_class);
            (*env)->DeleteLocalRef(env, os);
        }
    }

    /* Get response code */
    jmethodID getCode = (*env)->GetMethodID(env, conn_class, "getResponseCode", "()I");
    resp.status = (*env)->CallIntMethod(env, conn, getCode);

    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        resp.status = 0;
        resp.error = strdup("Network error");
        (*env)->DeleteLocalRef(env, conn_class);
        (*env)->DeleteLocalRef(env, conn);
        (*env)->DeleteLocalRef(env, url_obj);
        (*env)->DeleteLocalRef(env, jurl);
        (*env)->DeleteLocalRef(env, url_class);
        (*g_vm)->DetachCurrentThread(g_vm);
        push_result(resp, params->cb, params->userdata);
        goto cleanup;
    }

    /* Read response body using BufferedReader */
    jmethodID getIS = (*env)->GetMethodID(env, conn_class, "getInputStream",
        "()Ljava/io/InputStream;");
    jobject is = (*env)->CallObjectMethod(env, conn, getIS);

    if ((*env)->ExceptionCheck(env) || !is) {
        /* Try error stream */
        (*env)->ExceptionClear(env);
        jmethodID getES = (*env)->GetMethodID(env, conn_class, "getErrorStream",
            "()Ljava/io/InputStream;");
        is = (*env)->CallObjectMethod(env, conn, getES);
    }

    if (is && !(*env)->ExceptionCheck(env) && params->binary) {
        /* Raw bytes: InputStream.read(byte[]) until EOF. HttpURLConnection
         * already inflated a gzip Content-Encoding it asked for itself. */
        jclass is_class = (*env)->GetObjectClass(env, is);
        jmethodID is_read = (*env)->GetMethodID(env, is_class, "read", "([B)I");
        jmethodID is_close = (*env)->GetMethodID(env, is_class, "close", "()V");
        jbyteArray chunk = (*env)->NewByteArray(env, 32768);
        size_t cap = 65536, len = 0;
        char *buf = (char *)malloc(cap);
        while (buf) {
            jint n = (*env)->CallIntMethod(env, is, is_read, chunk);
            if ((*env)->ExceptionCheck(env)) {
                (*env)->ExceptionClear(env);
                resp.error = strdup("Network error");
                break;
            }
            if (n < 0) break;
            if (len + (size_t)n + 1 > cap) {
                while (len + (size_t)n + 1 > cap) cap *= 2;
                char *grown = (char *)realloc(buf, cap);
                if (!grown) { free(buf); buf = NULL; break; }
                buf = grown;
            }
            (*env)->GetByteArrayRegion(env, chunk, 0, n, (jbyte *)(buf + len));
            len += (size_t)n;
        }
        if (buf) buf[len] = '\0';
        resp.body = buf;
        resp.body_len = buf ? (int)len : 0;
        (*env)->CallVoidMethod(env, is, is_close);
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        (*env)->DeleteLocalRef(env, chunk);
        (*env)->DeleteLocalRef(env, is_class);
        (*env)->DeleteLocalRef(env, is);
    } else if (is && !(*env)->ExceptionCheck(env)) {
        /* InputStreamReader(is) */
        jclass isr_class = (*env)->FindClass(env, "java/io/InputStreamReader");
        jmethodID isr_ctor = (*env)->GetMethodID(env, isr_class, "<init>",
            "(Ljava/io/InputStream;)V");
        jobject isr = (*env)->NewObject(env, isr_class, isr_ctor, is);

        /* BufferedReader(isr) */
        jclass br_class = (*env)->FindClass(env, "java/io/BufferedReader");
        jmethodID br_ctor = (*env)->GetMethodID(env, br_class, "<init>",
            "(Ljava/io/Reader;)V");
        jobject br = (*env)->NewObject(env, br_class, br_ctor, isr);

        /* Read line by line into StringBuilder */
        jclass sb_class = (*env)->FindClass(env, "java/lang/StringBuilder");
        jmethodID sb_ctor = (*env)->GetMethodID(env, sb_class, "<init>", "()V");
        jobject sb = (*env)->NewObject(env, sb_class, sb_ctor);
        jmethodID sb_append = (*env)->GetMethodID(env, sb_class, "append",
            "(Ljava/lang/String;)Ljava/lang/StringBuilder;");
        jmethodID sb_toString = (*env)->GetMethodID(env, sb_class, "toString",
            "()Ljava/lang/String;");

        jmethodID br_readLine = (*env)->GetMethodID(env, br_class, "readLine",
            "()Ljava/lang/String;");
        jmethodID br_close = (*env)->GetMethodID(env, br_class, "close", "()V");

        while (1) {
            jstring line = (jstring)(*env)->CallObjectMethod(env, br, br_readLine);
            if (!line || (*env)->ExceptionCheck(env)) break;
            (*env)->CallObjectMethod(env, sb, sb_append, line);
            /* Add newline between lines */
            jstring nl = (*env)->NewStringUTF(env, "\n");
            (*env)->CallObjectMethod(env, sb, sb_append, nl);
            (*env)->DeleteLocalRef(env, nl);
            (*env)->DeleteLocalRef(env, line);
        }
        if ((*env)->ExceptionCheck(env)) {
            (*env)->ExceptionDescribe(env);
            (*env)->ExceptionClear(env);
        }

        (*env)->CallVoidMethod(env, br, br_close);

        jstring result = (jstring)(*env)->CallObjectMethod(env, sb, sb_toString);
        const char* body_chars = (*env)->GetStringUTFChars(env, result, NULL);
        resp.body = strdup(body_chars);
        resp.body_len = strlen(resp.body);
        (*env)->ReleaseStringUTFChars(env, result, body_chars);

        (*env)->DeleteLocalRef(env, result);
        (*env)->DeleteLocalRef(env, sb);
        (*env)->DeleteLocalRef(env, sb_class);
        (*env)->DeleteLocalRef(env, br);
        (*env)->DeleteLocalRef(env, br_class);
        (*env)->DeleteLocalRef(env, isr);
        (*env)->DeleteLocalRef(env, isr_class);
        (*env)->DeleteLocalRef(env, is);
    }

    LOGI("HTTP %s %s -> %d (%d bytes)", params->method ? params->method : "GET",
         params->url, resp.status, resp.body_len);

    (*env)->DeleteLocalRef(env, conn_class);
    (*env)->DeleteLocalRef(env, conn);
    (*env)->DeleteLocalRef(env, url_obj);
    (*env)->DeleteLocalRef(env, jurl);
    (*env)->DeleteLocalRef(env, url_class);

    (*g_vm)->DetachCurrentThread(g_vm);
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
