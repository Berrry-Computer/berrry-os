#pragma once
/* Core Animation presenter for the engine's retained layers (env.layers).
 *
 * The shared layer engine (engine/layers/) keeps the model, the clock, hit
 * testing and damage; every frame it hands this presenter the scene as data
 * (LayerSceneItem, engine/layers/layer_engine.h) through
 * BerrryHost.layers_present. Each layer becomes one CALayer above the
 * engine's base raster: contents uploaded only when the layer's pixels change
 * (texture serial + version), transform / opacity / clip set per frame inside
 * a CATransaction with implicit animations off, so the engine's own clock
 * decides every in-between frame. A frame the scene cannot express (a page
 * swipe, a perspective matrix) the engine composites in software instead and
 * this presenter takes its layers down for that frame. */
#import <QuartzCore/QuartzCore.h>
#import <TargetConditionals.h>
/* Platform-neutral: Runtime.m includes this on every Apple host (iOS, and the
 * Mac host and tools that build Runtime.m for macOS), so it names the view
 * class without importing UIKit/AppKit. LayerPresenter.m brings in UIKit. */
#if TARGET_OS_IPHONE
@class UIView;
typedef UIView BerrryLayerHostView;
#else
@class NSView;
typedef NSView BerrryLayerHostView;
#endif
#include "../../engine/layers/layer_engine.h"

typedef struct { float r, g, b, through; } BerrryEdge;
@interface BerrryLayerPresenter : NSObject
/* Layers go into a container at the bottom of `view`'s layer, under any
 * native subviews. `view` must be the canvas showing the engine's raster. */
// What the layers show at the canvas's top-left and bottom-left pixel: their
// color (premultiplied 0..255) and how much of the raster below comes through
// (1 = no layer there). The iOS host colors the strips outside the safe area
// with it. Not called while a page swipe's bands are up.
@property(nonatomic,copy) void (^edgesChanged)(BerrryEdge top, BerrryEdge bottom);
- (instancetype)initWithView:(BerrryLayerHostView *)view;
/* How many raster pixels one point holds (the screen scale). */
@property(nonatomic) CGFloat pixelsPerPoint;
/* Counters for tests: contents uploads and frames presented so far. */
@property(nonatomic, readonly) NSUInteger uploads;
@property(nonatomic, readonly) NSUInteger frames;
@property(nonatomic, readonly) NSUInteger liveLayers;
@end

/* Make `presenter` the target of BerrryHost.layers_present (nil = none: the
 * engine composites layers in software into the raster). Main thread. */
void berrry_set_layer_presenter(BerrryLayerPresenter *presenter);
/* The BerrryHost.layers_present body (Runtime.m forwards to it): 1 = shown,
 * 0 = no presenter, composite in software. (NULL, 0) takes every layer down. */
int berrry_layer_presenter_present(const LayerSceneItem *items, int count);
/* Live CALayers of the installed presenter (0 without one), for tests. */
int berrry_layer_presenter_live(void);
