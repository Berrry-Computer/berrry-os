#pragma once
#import <AppKit/AppKit.h>

/* The canvas of the Mac host (docs/mac-berrry-os.md). It shows the
 * engine's committed frame as its layer's contents, ticks the runtime from
 * the view's display link, presents retained layers as CALayers
 * (LayerPresenter.m), and turns the mouse into one finger, a scroll into a
 * drag, trackpad pinch into berrry_pinch and keys into berrry_key. The raster is in device
 * pixels (points x backingScaleFactor) and follows window resizes. */
@interface BerrryMacView : NSView
/* The widget tree (the repo's os) and the
 * data root holding data/ and state/. Set before the view joins a window:
 * the engine starts on the first layout. */
- (instancetype)initWithFrame:(NSRect)frame resources:(NSString *)resources
                   widgetRoot:(NSString *)widgetRoot documents:(NSString *)documents;
@property(nonatomic, readonly) BOOL ready;
@property(nonatomic, readonly, copy) NSString *widgetRoot, *documents;
/* Back, as Escape is on every host. */
- (void)goBack;
/* A trackpad pinch step (magnifyWithEvent: and the test driver): phase 0
 * began, 1 changed (magnification = this step's delta), 2 ended,
 * 3 cancelled; p in view points from the top left. */
- (void)pinchPhase:(int)phase magnification:(double)magnification at:(NSPoint)p;
/* Where the Mac pointer is hidden (env.hideCursorIn), in frame pixels, and
 * whether that covers p (view points; the test driver). */
@property(nonatomic) NSRect hiddenCursorPixels;
- (BOOL)hidesCursorAt:(NSPoint)p;
@end
