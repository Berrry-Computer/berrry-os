#ifndef GLES_SILENCE_DEPRECATION
#define GLES_SILENCE_DEPRECATION 1
#endif
#ifndef COREVIDEO_SILENCE_GL_DEPRECATION
#define COREVIDEO_SILENCE_GL_DEPRECATION 1
#endif
#import "LayerGL.h"
#import <OpenGLES/EAGL.h>
#import <QuartzCore/QuartzCore.h>
#import <UIKit/UIKit.h>
#include "../../engine/engine.h"
#include "../../engine/layers/gles/layer_app_gl.h"
#include "../../engine/layers/gles/layer_gles.h"
#include <os/lock.h>
#include <stdatomic.h>

/* See LayerGL.h. Everything below the "GL thread" line runs on berrry.gl with
 * the context current; the published table is the only state main reads. */

#define RING 3   /* GL draws one, CA shows another, one in flight between */

typedef struct {
    int w, h;
    CVPixelBufferRef pb[RING];
    CVOpenGLESTextureRef tex[RING];
    int back, front;     /* ring indexes; front -1 = nothing finished yet */
    unsigned batch;      /* the batch that last began this surface */
    uint32_t serial;     /* its LayerTexture's serial in that batch */
} GLSurface;

typedef struct {
    uint32_t serial, frame;
    CVPixelBufferRef pb;
} GLPublished;

static Runner *g_runner;
static atomic_int g_ready, g_suspended, g_kick_queued, g_notify_queued;
static CFRunLoopRef g_loop;
static EAGLContext *g_context;
static CVOpenGLESTextureCacheRef g_cache;
static CADisplayLink *g_link;
static void (^g_frame_handler)(void);

/* GL thread only. */
static GLSurface g_surfaces[GL_RESOURCE_CAP];
static int g_touched[GL_RESOURCE_CAP], g_touched_count;
static unsigned g_batch;
static LayerEngine *g_engine;
static const void *g_engine_programs;
static int g_engine_used;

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
        if (s->tex[i]) CFRelease(s->tex[i]);
        if (s->pb[i]) CVPixelBufferRelease(s->pb[i]);
    }
    memset(s, 0, sizeof(*s));
    s->front = -1;
}

static int alloc_surface(GLSurface *s, int w, int h) {
    release_surface(s);
    NSDictionary *attrs = @{
        (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{},
        (__bridge NSString *)kCVPixelBufferOpenGLESCompatibilityKey: @YES,
        (__bridge NSString *)kCVPixelBufferOpenGLESTextureCacheCompatibilityKey: @YES,
    };
    for (int i = 0; i < RING; i++) {
        if (CVPixelBufferCreate(kCFAllocatorDefault, (size_t)w, (size_t)h,
                                kCVPixelFormatType_32BGRA,
                                (__bridge CFDictionaryRef)attrs, &s->pb[i]) != kCVReturnSuccess ||
            CVOpenGLESTextureCacheCreateTextureFromImage(kCFAllocatorDefault, g_cache, s->pb[i],
                NULL, GL_TEXTURE_2D, GL_RGBA, w, h, GL_BGRA, GL_UNSIGNED_BYTE, 0,
                &s->tex[i]) != kCVReturnSuccess) {
            NSLog(@"[gl] surface %dx%d: no IOSurface-backed texture", w, h);
            release_surface(s);
            return 0;
        }
        glBindTexture(CVOpenGLESTextureGetTarget(s->tex[i]), CVOpenGLESTextureGetName(s->tex[i]));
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
    return CVOpenGLESTextureGetName(s->tex[s->back]);
}

/* LayerAppGLHooks.surface_sample: a surface sampled by another (render to
 * texture): the buffer drawn this batch, else the one on screen. */
static unsigned int surface_sample(void *user, LayerEngine *e, int sid) {
    (void)user; (void)e;
    if (sid <= 0 || sid > GL_RESOURCE_CAP) return 0;
    GLSurface *s = &g_surfaces[sid - 1];
    int i = s->batch == g_batch ? s->back : s->front;
    if (i < 0 || i >= RING || !s->tex[i]) return 0;
    return CVOpenGLESTextureGetName(s->tex[i]);
}

static const LayerAppGLHooks g_hooks = { surface_target, NULL, surface_sample };

static int make_context(void) {
    g_context = [[EAGLContext alloc] initWithAPI:kEAGLRenderingAPIOpenGLES3];
    if (!g_context || ![EAGLContext setCurrentContext:g_context]) {
        g_context = nil;
        return 0;
    }
    if (CVOpenGLESTextureCacheCreate(kCFAllocatorDefault, NULL, g_context, NULL, &g_cache) !=
        kCVReturnSuccess) {
        [EAGLContext setCurrentContext:nil];
        g_context = nil;
        g_cache = NULL;
        return 0;
    }
    return 1;
}

static void drop_context(void) {
    for (int i = 0; i < GL_RESOURCE_CAP; i++) release_surface(&g_surfaces[i]);
    if (g_cache) { CFRelease(g_cache); g_cache = NULL; }
    if (g_context) glFinish();
    [EAGLContext setCurrentContext:nil];
    g_context = nil;   // its programs, buffers and FBOs go with it
}

/* The Runner's engine was replaced (a JS reload): every GL name the old one
 * stored died with it, so start from a fresh context rather than leak them.
 * The new engine's tables start at zero and rebuild on first use. */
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

static void gl_tick(void) {
    if (atomic_load(&g_suspended) || !atomic_load(&g_ready)) { g_link.paused = YES; return; }
    int64_t now_ms = (int64_t)(CACurrentMediaTime() * 1000.0);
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
    /* The scene only presents when a card changes, so without this the FPS
     * readout counts ~6 frames a second under a shader running at 60. */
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
        CVOpenGLESTextureCacheFlush(g_cache, 0);
        notify_main();
    }
    if (!more) g_link.paused = YES;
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

/* The GPU stream executor's own context: its textures, programs and FBOs
 * must not die with g_context on a JS reload (switch_engine), and its state
 * must not leak into the app GL layers' drain. Same thread, so the two never
 * run at once. */
static EAGLContext *g_gps_context;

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
            if (!g_gps_context) g_gps_context = [[EAGLContext alloc] initWithAPI:kEAGLRenderingAPIOpenGLES3];
            [EAGLContext setCurrentContext:g_gps_context];
            fn(arg);
            [EAGLContext setCurrentContext:g_context];
        }
    });
}

void berrry_gl_kick(void) {
    if (!atomic_load(&g_ready) || atomic_load(&g_suspended)) return;
    if (atomic_exchange(&g_kick_queued, 1)) return;
    gl_post(^{
        atomic_store(&g_kick_queued, 0);
        if (!atomic_load(&g_suspended)) g_link.paused = NO;
    });
}

/* iOS terminates an app that issues GL commands in the background: stop
 * ticking when the app resigns active, and drain the GPU before it goes. */
static void observe_lifecycle(void) {
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserverForName:UIApplicationWillResignActiveNotification object:nil
                     queue:nil usingBlock:^(NSNotification *n) {
        (void)n;
        atomic_store(&g_suspended, 1);
    }];
    [nc addObserverForName:UIApplicationDidEnterBackgroundNotification object:nil
                     queue:nil usingBlock:^(NSNotification *n) {
        (void)n;
        atomic_store(&g_suspended, 1);
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        gl_post(^{
            g_link.paused = YES;
            if (g_context) glFinish();
            dispatch_semaphore_signal(done);
        });
        // Bounded: the GL thread may be waiting on the layers lock.
        dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 250 * NSEC_PER_MSEC));
    }];
    [nc addObserverForName:UIApplicationDidBecomeActiveNotification object:nil
                     queue:nil usingBlock:^(NSNotification *n) {
        (void)n;
        atomic_store(&g_suspended, 0);
        berrry_gl_kick();   // a repeating batch resumes on its own
    }];
}

int berrry_gl_start(Runner *r) {
    static dispatch_once_t once;
    static int ok;
    g_runner = r;
    dispatch_once(&once, ^{
        const char *flag = getenv("BERRRY_APP_GL");
        if (flag && !strcmp(flag, "0")) return;
        for (int i = 0; i < GL_RESOURCE_CAP; i++) g_surfaces[i].front = -1;
        dispatch_semaphore_t up = dispatch_semaphore_create(0);
        __block int started = 0;
        NSThread *thread = [[NSThread alloc] initWithBlock:^{
            started = make_context();
            if (started) {
                const char *version = (const char *)glGetString(GL_VERSION);
                NSLog(@"[gl] app GL up: %s", version ? version : "?");
                g_loop = (CFRunLoopRef)CFRetain(CFRunLoopGetCurrent());
                g_link = [CADisplayLink displayLinkWithTarget:[BerrryGLTicker new]
                                                     selector:@selector(tick:)];
                g_link.paused = YES;
                [g_link addToRunLoop:NSRunLoop.currentRunLoop forMode:NSDefaultRunLoopMode];
            } else {
                NSLog(@"[gl] no OpenGL ES 3 context: env.layers.gl stays off");
            }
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
        // The GL thread reads r->layers under the env.layers lock, also when
        // JS runs on main (BERRRY_JS_THREAD=0).
        berrry_layers_set_locking(1);
        atomic_store(&g_ready, 1);
        dispatch_async(dispatch_get_main_queue(), ^{ observe_lifecycle(); });
    });
    return ok;
}
