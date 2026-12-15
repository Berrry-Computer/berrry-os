/* What hosts/ios/Runtime.m calls outside itself, for the Mac-side builds that
 * leave out the UIKit/AV/GLES parts of the iOS app: the Mac host (M1 of
 * docs/mac-berrry-os.md) and the tools that run the iOS runtime on the Mac
 * (tools/ios/app-sweep.sh, tools/ios/test-http.mjs).
 *
 * Every definition is weak, so a build that does have the real one (a later
 * Mac LayerPresenter, ANGLE LayerGL, PCMPlayer, MacServices) simply links it
 * and wins. Each stub answers "not here": the engine then composites layers
 * in software, appGl is false, the PCM sink does not open. */
#import <Foundation/Foundation.h>
#include <stdint.h>

#define WEAK __attribute__((weak))

/* LayerPresenter.h: no Core Animation presenter, layers composite in software. */
@class BerrryLayerPresenter;
WEAK void berrry_set_layer_presenter(BerrryLayerPresenter *presenter) { (void)presenter; }
WEAK int berrry_layer_presenter_present(const void *items, int count) { (void)items; (void)count; return 0; }
WEAK int berrry_layer_presenter_live(void) { return 0; }

/* LayerGL.h: no GL context (env.capabilities.appGl stays false). The wine
 * guest's GPU stream executor then finds no GL and keeps its software path. */
struct Runner;
WEAK int berrry_gl_start(struct Runner *r) { (void)r; return 0; }
WEAK int berrry_gl_ready(void) { return 0; }
WEAK void berrry_gl_kick(void) {}
WEAK int berrry_gl_read(int surface, uint32_t serial, uint32_t *dst, int w, int h) {
    (void)surface; (void)serial; (void)dst; (void)w; (void)h; return 0;
}
/* LayerPresenter.m on the Mac (no GL thread before M5): no GL frames. */
typedef struct __CVBuffer *CVPixelBufferRef;
WEAK CVPixelBufferRef berrry_gl_copy_frame(int surface, uint32_t serial, uint32_t *frame) {
    (void)surface; (void)serial; if (frame) *frame = 0; return NULL;
}
WEAK void berrry_gl_set_frame_handler(void (^handler)(void)) { (void)handler; }
WEAK void berrry_gl_worker_post(void (*fn)(void *arg), void *arg) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ queue = dispatch_queue_create("berrry.gl-none", DISPATCH_QUEUE_SERIAL); });
    dispatch_async(queue, ^{ fn(arg); });
}

/* PCMPlayer.h: the native PCM sink for the wine mixer is not there. */
WEAK int berrry_pcm_native_open(void) { return -1; }
WEAK int berrry_pcm_native_write(const int16_t *pcm, int n) { (void)pcm; (void)n; return 0; }
WEAK int berrry_pcm_native_status(uint64_t *heard, uint32_t *lead) {
    if (heard) *heard = 0;
    if (lead) *lead = 0;
    return -1;
}
WEAK void berrry_pcm_native_close(void) {}
WEAK void berrry_pcm_native_thread_begin(void) {}

/* CommandJob.h: the HOME commands get (env.system.homeDirectory). */
WEAK NSString *BerrryUserHome(void) { return NSHomeDirectory(); }
/* NativeServices.m: -1 = unknown, the engine keeps what describe set. */
WEAK int berrry_ios_hardware_keyboard(void) { return -1; }
/* Main.m: a job wants the process awake in the background. */
WEAK void berrry_keepalive_changed(int keep) { (void)keep; }
/* MacServices.m: the wine guest wants full speed (App Nap opt-out). */
WEAK void berrry_cpu_busy_changed(int on) { (void)on; }
/* MacAgents.m, left out of a build without the terminal (BERRRY_TERMINAL=0,
 * scripts/build-mac.sh): no login-shell probe, no agents, no projects. */
WEAK id BerrryMacAgentsPerform(NSString *operation, NSArray *arguments) { (void)operation; (void)arguments; return nil; }
WEAK NSString *BerrryMacProject(void) { return nil; }
WEAK BOOL BerrryMacClaimProject(NSString *path, NSString *lockDir) { (void)path; (void)lockDir; return YES; }
WEAK BOOL BerrryMacOpenProject(NSString *path) { (void)path; return NO; }
WEAK NSString *BerrryMacProjectSlug(NSString *path) { return path.lastPathComponent; }
