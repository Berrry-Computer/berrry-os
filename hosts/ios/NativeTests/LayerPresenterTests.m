#import <XCTest/XCTest.h>
#import <UIKit/UIKit.h>
#import "../LayerPresenter.h"
#include "../../../engine/berrry_host.h"

/* The iOS side of the layer engine: Core Animation draws the scene the
 * shared engine hands it, and a page swipe (which the scene cannot express)
 * falls back to the software compositor. Also pins the host's cadence: an
 * LCD animates at the display link (VSYNC), never the e-ink INK clock. */
@interface LayerPresenterTests : XCTestCase
@end

/* The per-instance entry point, so the test does not swap out the presenter
 * the host app installed. */
@interface BerrryLayerPresenter (Testing)
- (int)present:(const LayerSceneItem *)items count:(int)count;
@end

@implementation LayerPresenterTests

static LayerSceneItem item(int slot, float tx, float ty, const uint32_t *px) {
    LayerSceneItem it;
    memset(&it, 0, sizeof(it));
    it.slot = slot;
    it.texture_serial = (uint32_t)(100 + slot);
    it.texture_version = 1;
    it.pixels = px;
    it.tex_w = it.tex_h = 4;
    it.a = it.d = 1;
    it.tx = tx;
    it.ty = ty;
    it.opacity = 1;
    return it;
}

- (void)testHostRunsAtDisplayCadence {
    const BerrryHost *host = berrry_engine_host();
    XCTAssertTrue(host != NULL);
    if (host) XCTAssertEqual(host->layer_cadence, LAYER_CADENCE_VSYNC);
}

- (void)testPresenterMapsSceneToLayersAndTakesThemDown {
    UIView *view = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 100, 100)];
    BerrryLayerPresenter *presenter = [[BerrryLayerPresenter alloc] initWithView:view];
    presenter.pixelsPerPoint = 1;
    uint32_t px[16];
    for (int i = 0; i < 16; i++) px[i] = 0xff0000ffu;
    LayerSceneItem items[2] = { item(0, 10, 10, px), item(1, 40, 20, px) };
    XCTAssertEqual([presenter present:items count:2], 1);
    XCTAssertEqual(presenter.liveLayers, 2u);
    XCTAssertEqual(presenter.frames, 1u);
    NSUInteger uploads = presenter.uploads;
    XCTAssertGreaterThanOrEqual(uploads, 2u);

    /* Same pixels, new position: a transform change, no new upload. */
    items[1].tx = 60;
    XCTAssertEqual([presenter present:items count:2], 1);
    XCTAssertEqual(presenter.uploads, uploads);
    XCTAssertEqual(presenter.frames, 2u);

    /* (NULL, 0): the engine composites in software this frame. */
    [presenter present:NULL count:0];
    XCTAssertEqual(presenter.liveLayers, 0u);
}

/* A page swipe over a layer-free page (a pageList) is still a scene: the
 * engine must keep compositing it, and must hand it to software, not to the
 * presenter. */
- (void)testZeroLayerSwipeComposesInSoftware {
    FrameBuffer fb;
    memset(&fb, 0, sizeof(fb));
    fb.w = 64; fb.h = 64;
    fb.pixels = (uint32_t *)calloc(64 * 64, sizeof(uint32_t));
    LayerEngine *e = layer_engine_create(&fb, NULL);
    layer_engine_set_cadence(e, LAYER_CADENCE_VSYNC);
    for (int i = 0; i < 64 * 64; i++) fb.pixels[i] = 0xff00ff00u;
    layer_engine_begin_render(e);
    layer_engine_end_render(e);
    XCTAssertEqual(layer_engine_capture(e, 1000), 0);
    XCTAssertTrue(layer_engine_swipe(e, -20, 0, 64, 1010, -10, 1000));
    XCTAssertTrue(layer_engine_swipe_reveal(e, 1));
    for (int i = 0; i < 64 * 64; i++) fb.pixels[i] = 0xffff0000u;
    layer_engine_begin_render(e);
    layer_engine_end_render(e);
    XCTAssertGreaterThan(layer_engine_capture(e, 1012), 0);
    /* A layer-free swipe is a presenter scene now: backdrop, outgoing and
     * incoming page (swipe_scene). The software path below still composes it. */
    XCTAssertEqual(layer_engine_scene(e, NULL, 0), 3);
    layer_engine_capture_and_composite(e, 1012);
    XCTAssertEqual(fb.pixels[5 * 64 + 2], 0xff00ff00u);
    XCTAssertEqual(fb.pixels[5 * 64 + 60], 0xffff0000u);
    layer_engine_swipe_end(e, 1, 1020);
    for (long long t = 1036; t < 1500 && layer_engine_needs_frame(e); t += 16)
        layer_engine_animate_and_composite(e, t);
    XCTAssertFalse(layer_engine_settling(e));
    XCTAssertEqual(fb.pixels[5 * 64 + 2], 0xffff0000u);
    layer_engine_destroy(e);
    free(fb.pixels);
}

@end
