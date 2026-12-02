/* hosts/android/jni/gl_worker_egl.c -- BerrryHost.gl_worker_post on Android: one
 * thread with an OpenGL ES 3 context of its own (a 1x1 pbuffer; the work
 * renders into its own framebuffer objects). The wine guest's GPU stream
 * executor (engine/wine/gps/) drains there.
 *
 * Not the layer compositor's thread (layer_gpu.c): that context belongs to a
 * window and goes with it (surface lost, detach/attach), and the executor's
 * textures and programs must live as long as the guest's device does. Same
 * rule as every GL thread here: never main, never the JS thread.
 *
 * Started on the first post (only a GPU program ever posts), stopped by
 * gl_worker_egl_stop() from a_shutdown (exit and .so swap: the thread runs
 * this .so's code, so it must be gone before the loader unmaps it). */
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>
#include <android/log.h>
#include <pthread.h>
#include <stdlib.h>

#define LOG(...) __android_log_print(ANDROID_LOG_INFO, "VibeGps", __VA_ARGS__)

typedef struct Job {
    void (*fn)(void*);
    void* arg;
    struct Job* next;
} Job;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cv = PTHREAD_COND_INITIALIZER;
static Job *g_head, *g_tail;
static pthread_t g_thread;
static int g_started, g_quit;

static void* worker(void* arg) {
    (void)arg;
    pthread_setname_np(pthread_self(), "berrry-gps-gl");
    EGLDisplay dpy = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    EGLContext ctx = EGL_NO_CONTEXT;
    EGLSurface surf = EGL_NO_SURFACE;
    if (dpy != EGL_NO_DISPLAY && eglInitialize(dpy, NULL, NULL)) {
        const EGLint cfg_attrs[] = {
            EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT_KHR, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT,
            EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
            EGL_NONE,
        };
        EGLConfig cfg;
        EGLint n = 0;
        if (eglChooseConfig(dpy, cfg_attrs, &cfg, 1, &n) && n > 0) {
            const EGLint ctx_attrs[] = { EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE };
            const EGLint pb_attrs[] = { EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE };
            ctx = eglCreateContext(dpy, cfg, EGL_NO_CONTEXT, ctx_attrs);
            surf = eglCreatePbufferSurface(dpy, cfg, pb_attrs);
            if (ctx == EGL_NO_CONTEXT || surf == EGL_NO_SURFACE || !eglMakeCurrent(dpy, surf, surf, ctx)) {
                LOG("no ES3 pbuffer context (0x%x): the guest keeps its software paths", eglGetError());
                if (ctx != EGL_NO_CONTEXT) eglDestroyContext(dpy, ctx);
                if (surf != EGL_NO_SURFACE) eglDestroySurface(dpy, surf);
                ctx = EGL_NO_CONTEXT;
                surf = EGL_NO_SURFACE;
            } else {
                LOG("GPU stream GL thread up: %s / %s", (const char*)glGetString(GL_RENDERER), (const char*)glGetString(GL_VERSION));
            }
        }
    }
    for (;;) {
        pthread_mutex_lock(&g_mu);
        while (!g_head && !g_quit) pthread_cond_wait(&g_cv, &g_mu);
        Job* j = g_head;
        if (j) {
            g_head = j->next;
            if (!g_head) g_tail = NULL;
        }
        int quit = !j && g_quit;
        pthread_mutex_unlock(&g_mu);
        if (quit) break;
        /* Without a context the job still runs: gps_gles_new() finds no GL
         * and the kick answers 0. */
        j->fn(j->arg);
        free(j);
    }
    if (ctx != EGL_NO_CONTEXT) {
        eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        eglDestroyContext(dpy, ctx);
        eglDestroySurface(dpy, surf);
    }
    eglReleaseThread();
    return NULL;
}

void gl_worker_egl_post(void (*fn)(void*), void* arg) {
    Job* j = (Job*)malloc(sizeof *j);
    if (!j) return;
    j->fn = fn;
    j->arg = arg;
    j->next = NULL;
    pthread_mutex_lock(&g_mu);
    if (!g_started) {
        g_quit = 0;
        if (pthread_create(&g_thread, NULL, worker, NULL) != 0) {
            pthread_mutex_unlock(&g_mu);
            free(j);
            LOG("no GL thread");
            /* Nothing will run fn: run it here with no context, so the
             * waiter is answered (the executor finds no GL). */
            fn(arg);
            return;
        }
        g_started = 1;
    }
    if (g_tail) g_tail->next = j;
    else g_head = j;
    g_tail = j;
    pthread_cond_signal(&g_cv);
    pthread_mutex_unlock(&g_mu);
}

/* Runs the queued jobs, then ends the thread and its context. */
void gl_worker_egl_stop(void) {
    pthread_mutex_lock(&g_mu);
    if (!g_started) { pthread_mutex_unlock(&g_mu); return; }
    g_quit = 1;
    pthread_cond_signal(&g_cv);
    pthread_mutex_unlock(&g_mu);
    pthread_join(g_thread, NULL);
    pthread_mutex_lock(&g_mu);
    g_started = 0;
    g_quit = 0;
    pthread_mutex_unlock(&g_mu);
}
