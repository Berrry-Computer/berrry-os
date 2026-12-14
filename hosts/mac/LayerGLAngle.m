/* App shader layers (env.layers.gl) on the Mac: LayerGL.h's contract (the
 * iOS file is hosts/ios/LayerGL.m) on ANGLE, OpenGL ES 3 over Metal
 * (docs/mac-berrry-os.md, M5). The same executor Android and iOS run
 * (engine/layers/gles/layer_app_gl.c), the same GLSL ES app shaders.
 *
 * One EGL context on its own thread ("berrry.gl"), never main and never the
 * JS thread. Each GL surface renders into a ring of IOSurface-backed
 * CVPixelBuffers, each bound as an EGL pbuffer
 * (EGL_ANGLE_iosurface_client_buffer) and through eglBindTexImage to a GL
 * texture: the texture and the IOSurface are the same memory. A finished
 * frame is published by surface and texture serial; the Core Animation
 * presenter (hosts/ios/LayerPresenter.m, unchanged) sets that IOSurface as the
 * layer's contents on main. No pixel crosses the CPU.
 *
 * ANGLE is weak-linked (scripts/build-mac.sh: -weak_library, rpath
 * Contents/Frameworks). An app bundle without libEGL/libGLESv2 (an export
 * whose closure never uses env.layers.gl) starts with the EGL entry points
 * NULL: berrry_gl_start returns 0, env.capabilities.appGl stays false and the
 * apps draw their fallback. BERRRY_APP_GL=0 does the same on purpose.
 * BERRRY_GL_STATS=1 logs the GL thread's frame time every 2 s. */
#import "../ios/LayerGL.h"
#import <AppKit/AppKit.h>
#import <IOSurface/IOSurface.h>
#import <QuartzCore/QuartzCore.h>
#include "../../engine/engine.h"
#include "../../engine/layers/gles/layer_app_gl.h"
#include "../../engine/layers/gles/layer_gles.h"
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <EGL/eglext_angle.h>
#include <GLES2/gl2ext.h>
#include <os/lock.h>
#include <stdatomic.h>

/* Weak: NULL when the dylib is not in the bundle. */
extern __typeof__(eglGetPlatformDisplay) eglGetPlatformDisplay __attribute__((weak_import));

#define RING 3   /* GL draws one, CA shows another, one in flight between */

typedef struct {
    int w, h;
    CVPixelBufferRef pb[RING];
    EGLSurface pbuf[RING];
    GLuint tex[RING];
    int back, front;     /* ring indexes; front -1 = nothing finished yet */
    unsigned batch;      /* the batch that last began this surface */
    uint32_t serial;     /* its LayerTexture's serial in that batch */
} GLSurface;

typedef struct {
    uint32_t serial, frame;
    CVPixelBufferRef pb;
} GLPublished;

static Runner *g_runner;
static atomic_int g_ready, g_kick_queued, g_notify_queued;
static CFRunLoopRef g_loop;
static EGLDisplay g_display = EGL_NO_DISPLAY;
static EGLConfig g_config;
static EGLContext g_context = EGL_NO_CONTEXT;
static EGLint g_tex_target = EGL_TEXTURE_2D;
static CADisplayLink *g_link;
static void (^g_frame_handler)(void);

/* GL thread only. */
static GLSurface g_surfaces[GL_RESOURCE_CAP];
static int g_touched[GL_RESOURCE_CAP], g_touched_count;
static unsigned g_batch;
static LayerEngine *g_engine;
static const void *g_engine_programs;
static int g_engine_used;
static int g_stats;
static double g_stat_ms, g_stat_max;
static int g_stat_n;
static int64_t g_stat_t0;

/* Main reads, the GL thread writes. */
static GLPublished g_published[GL_RESOURCE_CAP];
static os_unfair_lock g_pub_lock = OS_UNFAIR_LOCK_INIT;

int berrry_gl_ready(void) { return atomic_load(&g_ready); }

void berrry_gl_set_frame_handler(void (^handler)(void)) { g_frame_handler = [handler copy]; }

CVPixelBufferRef berrry_gl_copy_frame(int surface, uint32_t serial, uint32_t *frame) {
    if (surface <= 0 || surface > GL_RESOURCE_CAP) return NULL;
    CVPixelBufferRef pb = NULL;
    os_unfair_lock_lock(&g_pub_lock);
    GLPublished *p = &g_published[surface - 1];
    if (p->pb && p->serial == serial) {
        pb = CVPixelBufferRetain(p->pb);
        if (frame) *frame = p->frame;
    }
    os_unfair_lock_unlock(&g_pub_lock);
    return pb;
}

int berrry_gl_read(int surface, uint32_t serial, uint32_t *dst, int w, int h) {
    CVPixelBufferRef pb = berrry_gl_copy_frame(surface, serial, NULL);
    if (!pb) return 0;
    int ok = 0;
    if (CVPixelBufferLockBaseAddress(pb, kCVPixelBufferLock_ReadOnly) == kCVReturnSuccess) {
        const uint8_t *base = CVPixelBufferGetBaseAddress(pb);
        size_t stride = CVPixelBufferGetBytesPerRow(pb);
        int sw = (int)CVPixelBufferGetWidth(pb), sh = (int)CVPixelBufferGetHeight(pb);
        if (base && sw > 0 && sh > 0 && w > 0 && h > 0) {
            for (int y = 0; y < h; y++) {
                /* GL rows run bottom-up. */
                const uint8_t *row = base + (size_t)(sh - 1 - (int)((int64_t)y * sh / h)) * stride;
                for (int x = 0; x < w; x++) {
                    const uint8_t *p = row + (size_t)((int64_t)x * sw / w) * 4;  /* BGRA */
                    dst[(size_t)y * w + x] = (uint32_t)p[3] << 24 | (uint32_t)p[0] << 16 |
                                             (uint32_t)p[1] << 8 | p[2];
                }
            }
            ok = 1;
        }
        CVPixelBufferUnlockBaseAddress(pb, kCVPixelBufferLock_ReadOnly);
    }
    CVPixelBufferRelease(pb);
    return ok;
}

static void clear_published(void) {
    os_unfair_lock_lock(&g_pub_lock);
    for (int i = 0; i < GL_RESOURCE_CAP; i++) {
        if (g_published[i].pb) CVPixelBufferRelease(g_published[i].pb);
        memset(&g_published[i], 0, sizeof(g_published[i]));
    }
    os_unfair_lock_unlock(&g_pub_lock);
}

static void notify_main(void) {
    if (atomic_exchange(&g_notify_queued, 1)) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        atomic_store(&g_notify_queued, 0);
        if (g_frame_handler) g_frame_handler();
    });
}

/* ---- GL thread ---------------------------------------------------------- */

static void release_surface(GLSurface *s) {
    for (int i = 0; i < RING; i++) {
        if (s->tex[i]) {
            if (s->pbuf[i]) eglReleaseTexImage(g_display, s->pbuf[i], EGL_BACK_BUFFER);
            glDeleteTextures(1, &s->tex[i]);
        }
        if (s->pbuf[i]) eglDestroySurface(g_display, s->pbuf[i]);
        if (s->pb[i]) CVPixelBufferRelease(s->pb[i]);
    }
    memset(s, 0, sizeof(*s));
    s->front = -1;
}

static int alloc_surface(GLSurface *s, int w, int h) {
    release_surface(s);
    NSDictionary *attrs = @{
        (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{},
        (__bridge NSString *)kCVPixelBufferMetalCompatibilityKey: @YES,
    };
    for (int i = 0; i < RING; i++) {
        IOSurfaceRef io = NULL;
        if (CVPixelBufferCreate(kCFAllocatorDefault, (size_t)w, (size_t)h,
                                kCVPixelFormatType_32BGRA, (__bridge CFDictionaryRef)attrs,
                                &s->pb[i]) == kCVReturnSuccess)
            io = CVPixelBufferGetIOSurface(s->pb[i]);
        const EGLint pattrs[] = {
            EGL_WIDTH, w, EGL_HEIGHT, h,
            EGL_IOSURFACE_PLANE_ANGLE, 0,
            EGL_TEXTURE_TARGET, g_tex_target,
            EGL_TEXTURE_INTERNAL_FORMAT_ANGLE, GL_BGRA_EXT,
            EGL_TEXTURE_FORMAT, EGL_TEXTURE_RGBA,
            EGL_TEXTURE_TYPE_ANGLE, GL_UNSIGNED_BYTE,
            EGL_NONE,
        };
        if (io) s->pbuf[i] = eglCreatePbufferFromClientBuffer(g_display, EGL_IOSURFACE_ANGLE,
                                                              (EGLClientBuffer)io, g_config, pattrs);
        if (!io || s->pbuf[i] == EGL_NO_SURFACE) {
            NSLog(@"[gl] surface %dx%d: no IOSurface pbuffer (egl 0x%x)", w, h, eglGetError());
            s->pbuf[i] = NULL;
            release_surface(s);
            return 0;
        }
        glGenTextures(1, &s->tex[i]);
        glBindTexture(GL_TEXTURE_2D, s->tex[i]);
        if (!eglBindTexImage(g_display, s->pbuf[i], EGL_BACK_BUFFER)) {
            NSLog(@"[gl] surface %dx%d: eglBindTexImage failed (0x%x)", w, h, eglGetError());
            release_surface(s);
            return 0;
        }
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    }
    glBindTexture(GL_TEXTURE_2D, 0);
    s->w = w; s->h = h;
    s->front = -1;
    return 1;
}

/* LayerAppGLHooks.surface_target: the ring buffer after the one on screen,
 * chosen once per surface per batch. Under the layers lock. */
static unsigned int surface_target(void *user, LayerEngine *e, int sid, int w, int h) {
    (void)user;
    if (sid <= 0 || sid > GL_RESOURCE_CAP) return 0;
    GLSurface *s = &g_surfaces[sid - 1];
    if ((s->w != w || s->h != h || !s->tex[0]) && !alloc_surface(s, w, h)) return 0;
    if (s->batch != g_batch) {
        AppGLSurface *gs = &e->gl_surfaces[sid - 1];
        LayerTexture *t = e->texture_handles[gs->texture_handle - 1];
        s->batch = g_batch;
        s->back = (s->front + 1) % RING;
        s->serial = t ? t->serial : 0;
        g_touched[g_touched_count++] = sid;
    }
    g_engine_used = 1;
    return s->tex[s->back];
}

/* LayerAppGLHooks.surface_sample: a surface sampled by another (render to
 * texture): the buffer drawn this batch, else the one on screen. */
static unsigned int surface_sample(void *user, LayerEngine *e, int sid) {
    (void)user; (void)e;
    if (sid <= 0 || sid > GL_RESOURCE_CAP) return 0;
    GLSurface *s = &g_surfaces[sid - 1];
    int i = s->batch == g_batch ? s->back : s->front;
    if (i < 0 || i >= RING || !s->tex[i]) return 0;
    return s->tex[i];
}

static const LayerAppGLHooks g_hooks = { surface_target, NULL, surface_sample };

static EGLContext new_context(void) {
    const EGLint cattrs[] = { EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE };
    return eglCreateContext(g_display, g_config, EGL_NO_CONTEXT, cattrs);
}

static int make_context(void) {
    g_context = new_context();
    if (g_context == EGL_NO_CONTEXT ||
        !eglMakeCurrent(g_display, EGL_NO_SURFACE, EGL_NO_SURFACE, g_context)) {
        if (g_context != EGL_NO_CONTEXT) eglDestroyContext(g_display, g_context);
        g_context = EGL_NO_CONTEXT;
        return 0;
    }
    return 1;
}

static void drop_context(void) {
    for (int i = 0; i < GL_RESOURCE_CAP; i++) release_surface(&g_surfaces[i]);
    if (g_context != EGL_NO_CONTEXT) glFinish();
    eglMakeCurrent(g_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
    if (g_context != EGL_NO_CONTEXT) eglDestroyContext(g_display, g_context);
    g_context = EGL_NO_CONTEXT;   // its programs, buffers and FBOs go with it
}

/* The Runner's engine was replaced (a JS reload): every GL name the old one
 * stored died with it, so start from a fresh context rather than leak them. */
static void switch_engine(LayerEngine *e) {
    if (g_engine_used) {
        drop_context();
        clear_published();
        if (!make_context()) {
            NSLog(@"[gl] context lost on engine switch");
            atomic_store(&g_ready, 0);
        }
    }
    g_engine = e;
    g_engine_programs = e ? (const void *)e->gl_programs : NULL;
    g_engine_used = 0;
}

static void stats_add(double ms) {
    int64_t now = monotonic_ms();
    if (!g_stat_t0) g_stat_t0 = now;
    g_stat_ms += ms; g_stat_n++;
    if (ms > g_stat_max) g_stat_max = ms;
    if (now - g_stat_t0 >= 2000) {
        NSLog(@"[gl] stats: %d frames in %lld ms (%.1f fps), GL frame avg %.2f ms max %.2f ms",
              g_stat_n, (long long)(now - g_stat_t0), g_stat_n * 1000.0 / (double)(now - g_stat_t0),
              g_stat_ms / g_stat_n, g_stat_max);
        g_stat_t0 = now; g_stat_ms = 0; g_stat_max = 0; g_stat_n = 0;
    }
}

static void gl_tick(void) {
    if (!atomic_load(&g_ready)) { g_link.paused = YES; return; }
    double t0 = CACurrentMediaTime();
    int64_t now_ms = (int64_t)(t0 * 1000.0);
    berrry_layers_lock();
    LayerEngine *e = g_runner ? g_runner->layers : NULL;
    if (e != g_engine || (e && (const void *)e->gl_programs != g_engine_programs)) switch_engine(e);
    int drew = 0;
    g_batch++;
    g_touched_count = 0;
    if (e && e->gl_dirty) {
        drew = layer_app_gl_drain(e, &g_hooks);
    } else if (e && e->gl_repeat_enabled && e->gl_repeat_count > 0 &&
               layer_engine_cadence(e) != LAYER_CADENCE_INK) {
        drew = layer_app_gl_replay(e, now_ms, &g_hooks);
    }
    if (drew) layer_engine_count_frame(e, monotonic_ms());
    int more = e && (e->gl_dirty || (e->gl_repeat_enabled && e->gl_repeat_count > 0 &&
                                     layer_engine_cadence(e) != LAYER_CADENCE_INK));
    int touched[GL_RESOURCE_CAP], count = g_touched_count;
    memcpy(touched, g_touched, (size_t)count * sizeof(int));
    berrry_layers_unlock();
    if (drew && count > 0) {
        /* Core Animation reads the IOSurface from another process: the GPU
         * must be done with it first. A dedicated thread can afford to wait. */
        glFinish();
        os_unfair_lock_lock(&g_pub_lock);
        for (int i = 0; i < count; i++) {
            GLSurface *s = &g_surfaces[touched[i] - 1];
            if (!s->pb[s->back]) continue;
            s->front = s->back;
            GLPublished *p = &g_published[touched[i] - 1];
            if (p->pb) CVPixelBufferRelease(p->pb);
            p->pb = CVPixelBufferRetain(s->pb[s->front]);
            p->serial = s->serial;
            p->frame++;
        }
        os_unfair_lock_unlock(&g_pub_lock);
        notify_main();
        if (g_stats) stats_add((CACurrentMediaTime() - t0) * 1000.0);
    }
    if (!more && g_link) g_link.paused = YES;
}

@interface BerrryGLTicker : NSObject
@end
@implementation BerrryGLTicker
- (void)tick:(CADisplayLink *)link { (void)link; @autoreleasepool { gl_tick(); } }
@end

static void gl_post(dispatch_block_t block) {
    if (!g_loop) return;
    CFRunLoopPerformBlock(g_loop, kCFRunLoopDefaultMode, block);
    CFRunLoopWakeUp(g_loop);
}

/* The GPU stream executor's own context (BerrryHost.gl_worker_post): its
 * names must not die with g_context on a JS reload. Same thread. */
static EGLContext g_gps_context = EGL_NO_CONTEXT;

void berrry_gl_worker_post(void (*fn)(void *arg), void *arg) {
    if (!g_loop || !atomic_load(&g_ready)) {
        static dispatch_queue_t q;
        static dispatch_once_t once;
        dispatch_once(&once, ^{ q = dispatch_queue_create("berrry.gps.nogl", DISPATCH_QUEUE_SERIAL); });
        dispatch_async(q, ^{ fn(arg); });
        return;
    }
    gl_post(^{
        @autoreleasepool {
            if (g_gps_context == EGL_NO_CONTEXT) g_gps_context = new_context();
            eglMakeCurrent(g_display, EGL_NO_SURFACE, EGL_NO_SURFACE, g_gps_context);
            fn(arg);
            eglMakeCurrent(g_display, EGL_NO_SURFACE, EGL_NO_SURFACE, g_context);
        }
    });
}

void berrry_gl_kick(void) {
    if (!atomic_load(&g_ready)) return;
    if (atomic_exchange(&g_kick_queued, 1)) return;
    gl_post(^{
        atomic_store(&g_kick_queued, 0);
        if (g_link) g_link.paused = NO;
        else gl_tick();   // the display link is not attached yet
    });
}

static int has_ext(const char *list, const char *name) {
    size_t n = strlen(name);
    for (const char *p = list; p && (p = strstr(p, name)); p += n)
        if ((p == list || p[-1] == ' ') && (p[n] == ' ' || p[n] == 0)) return 1;
    return 0;
}

/* ANGLE on Metal, ES3, IOSurface pbuffers: all or nothing. GL thread. */
static int egl_up(void) {
    if (!eglGetPlatformDisplay) {
        NSLog(@"[gl] ANGLE not in this bundle: env.layers.gl stays off");
        return 0;
    }
    const EGLAttrib dattrs[] = {
        EGL_PLATFORM_ANGLE_TYPE_ANGLE, EGL_PLATFORM_ANGLE_TYPE_METAL_ANGLE,
        EGL_NONE,
    };
    g_display = eglGetPlatformDisplay(EGL_PLATFORM_ANGLE_ANGLE, (void *)EGL_DEFAULT_DISPLAY, dattrs);
    EGLint major = 0, minor = 0;
    if (g_display == EGL_NO_DISPLAY || !eglInitialize(g_display, &major, &minor)) {
        NSLog(@"[gl] ANGLE Metal display failed (0x%x)", eglGetError());
        return 0;
    }
    const char *exts = eglQueryString(g_display, EGL_EXTENSIONS);
    if (!has_ext(exts, "EGL_ANGLE_iosurface_client_buffer") ||
        !has_ext(exts, "EGL_KHR_surfaceless_context")) {
        NSLog(@"[gl] ANGLE lacks iosurface/surfaceless: %s", exts ? exts : "?");
        eglTerminate(g_display);
        return 0;
    }
    eglBindAPI(EGL_OPENGL_ES_API);
    const EGLint cfg[] = {
        EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
        EGL_SURFACE_TYPE, EGL_PBUFFER_BIT,
        EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT,
        EGL_BIND_TO_TEXTURE_RGBA, EGL_TRUE,
        EGL_NONE,
    };
    EGLint n = 0;
    if (!eglChooseConfig(g_display, cfg, &g_config, 1, &n) || n < 1) {
        NSLog(@"[gl] no ES3 pbuffer config");
        eglTerminate(g_display);
        return 0;
    }
    EGLint target = 0;
    if (eglGetConfigAttrib(g_display, g_config, EGL_BIND_TO_TEXTURE_TARGET_ANGLE, &target) && target)
        g_tex_target = target;
    if (g_tex_target != EGL_TEXTURE_2D) {
        // The executor attaches surfaces as GL_TEXTURE_2D (Metal backend: always).
        NSLog(@"[gl] IOSurface binds to 0x%x, not TEXTURE_2D", g_tex_target);
        eglTerminate(g_display);
        return 0;
    }
    if (!make_context()) {
        NSLog(@"[gl] no ES3 context (0x%x)", eglGetError());
        eglTerminate(g_display);
        return 0;
    }
    const char *version = (const char *)glGetString(GL_VERSION);
    const char *renderer = (const char *)glGetString(GL_RENDERER);
    NSLog(@"[gl] app GL up: %s / %s (EGL %d.%d)", version ? version : "?",
          renderer ? renderer : "?", major, minor);
    return 1;
}

int berrry_gl_start(Runner *r) {
    static dispatch_once_t once;
    static int ok;
    g_runner = r;
    dispatch_once(&once, ^{
        const char *flag = getenv("BERRRY_APP_GL");
        if (flag && !strcmp(flag, "0")) return;
        const char *stats = getenv("BERRRY_GL_STATS");
        g_stats = stats && strcmp(stats, "0");
        for (int i = 0; i < GL_RESOURCE_CAP; i++) g_surfaces[i].front = -1;
        dispatch_semaphore_t up = dispatch_semaphore_create(0);
        __block int started = 0;
        NSThread *thread = [[NSThread alloc] initWithBlock:^{
            started = egl_up();
            if (started) g_loop = (CFRunLoopRef)CFRetain(CFRunLoopGetCurrent());
            dispatch_semaphore_signal(up);
            if (!started) return;
            [NSRunLoop.currentRunLoop addPort:[NSMachPort port] forMode:NSDefaultRunLoopMode];
            for (;;) @autoreleasepool {
                [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:NSDate.distantFuture];
            }
        }];
        thread.name = @"berrry.gl";
        thread.qualityOfService = NSQualityOfServiceUserInteractive;
        [thread start];
        dispatch_semaphore_wait(up, DISPATCH_TIME_FOREVER);
        ok = started;
        if (!ok) return;
        berrry_layers_set_locking(1);
        atomic_store(&g_ready, 1);
        /* The display link comes from a screen (AppKit, on main), then ticks
         * on the GL thread's run loop. Until then a kick ticks once. */
        dispatch_async(dispatch_get_main_queue(), ^{
            NSScreen *screen = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
            if (!screen) return;
            CADisplayLink *link = [screen displayLinkWithTarget:[BerrryGLTicker new]
                                                       selector:@selector(tick:)];
            link.paused = YES;
            gl_post(^{
                [link addToRunLoop:NSRunLoop.currentRunLoop forMode:NSDefaultRunLoopMode];
                g_link = link;
                g_link.paused = NO;   // the first tick pauses it again if idle
            });
        });
    });
    return ok;
}
