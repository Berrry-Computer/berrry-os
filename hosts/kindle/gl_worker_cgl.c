/* hosts/kindle/gl_worker_cgl.c -- an offscreen OpenGL 3.3 core context on its
 * own thread, for the Mac host runner (BerrryHost.gl_worker_post) and the
 * gps-replay test tool. It exists so the GPU stream executor
 * (engine/wine/gps/gps_gles.c) can be tested on the Mac with the same rule
 * the device hosts follow: GL calls run on one GL thread, never main, never
 * the JS thread.
 *
 * No drawable: the executor renders into its own framebuffer objects and
 * hands PRESENT frames back as pixels. macOS only (CGL); linked by
 * hosts/kindle/build-berrry-js-runner.sh for a host build with the guest. */
#define GL_SILENCE_DEPRECATION 1
#include <OpenGL/OpenGL.h>
#include <OpenGL/gl3.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

typedef struct Job {
    void (*fn)(void*);
    void* arg;
    struct Job* next;
} Job;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cv = PTHREAD_COND_INITIALIZER;
static Job *g_head, *g_tail;
static pthread_t g_thread;
static int g_started;

static CGLContextObj make_context(void) {
    CGLPixelFormatAttribute attrs[] = {
        kCGLPFAOpenGLProfile, (CGLPixelFormatAttribute)kCGLOGLPVersion_3_2_Core,
        kCGLPFAColorSize, (CGLPixelFormatAttribute)24,
        kCGLPFAAlphaSize, (CGLPixelFormatAttribute)8,
        kCGLPFADepthSize, (CGLPixelFormatAttribute)24,
        kCGLPFAStencilSize, (CGLPixelFormatAttribute)8,
        kCGLPFAAllowOfflineRenderers,
        (CGLPixelFormatAttribute)0,
    };
    CGLPixelFormatObj pf = NULL;
    GLint n = 0;
    if (CGLChoosePixelFormat(attrs, &pf, &n) != kCGLNoError || !pf) return NULL;
    CGLContextObj c = NULL;
    CGLCreateContext(pf, NULL, &c);
    CGLDestroyPixelFormat(pf);
    return c;
}

/* gps-replay: a context current on the calling thread (the tool is single
 * threaded, so its main thread is its GL thread). */
int gps_replay_gl_context(void) {
    static CGLContextObj c;
    if (!c) c = make_context();
    return c && CGLSetCurrentContext(c) == kCGLNoError;
}

static void* worker(void* arg) {
    (void)arg;
    pthread_setname_np("berrry-gl");
    CGLContextObj c = make_context();
    if (c) CGLSetCurrentContext(c);
    else fprintf(stderr, "gl_worker_cgl: no OpenGL 3.2+ core context\n");
    for (;;) {
        pthread_mutex_lock(&g_mu);
        while (!g_head) pthread_cond_wait(&g_cv, &g_mu);
        Job* j = g_head;
        g_head = j->next;
        if (!g_head) g_tail = NULL;
        pthread_mutex_unlock(&g_mu);
        /* Without a context the job still runs: gps_gles_new() then finds
         * no GL and the kick answers 0 (software paths). */
        j->fn(j->arg);
        free(j);
    }
    return NULL;
}

/* BerrryHost.gl_worker_post: queue fn(arg) on the GL thread. Never blocks. */
void berrry_gl_worker_post(void (*fn)(void*), void* arg);
typedef void (*GlPost)(void (*fn)(void*), void* arg);
/* hosts/kindle.c's weak hook: this build has a GL thread. */
GlPost berrry_gl_worker_poster(void) { return berrry_gl_worker_post; }

void berrry_gl_worker_post(void (*fn)(void*), void* arg) {
    Job* j = (Job*)malloc(sizeof *j);
    if (!j) return;
    j->fn = fn;
    j->arg = arg;
    j->next = NULL;
    pthread_mutex_lock(&g_mu);
    if (!g_started) {
        g_started = 1;
        pthread_create(&g_thread, NULL, worker, NULL);
        pthread_detach(g_thread);
    }
    if (g_tail) g_tail->next = j;
    else g_head = j;
    g_tail = j;
    pthread_cond_signal(&g_cv);
    pthread_mutex_unlock(&g_mu);
}
