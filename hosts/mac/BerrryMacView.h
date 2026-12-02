#pragma once
#import <AppKit/AppKit.h>

/* The canvas of the Mac host (docs/mac-berrry-os.md, M1). It shows the
 * engine's committed frame as its layer's contents, ticks the runtime from
 * the view's display link, and turns the mouse into one finger, trackpad
 * pinch into berrry_pinch and keys into berrry_key. The raster is in device
 * pixels (points x backingScaleFactor) and follows window resizes. */
@interface BerrryMacView : NSView
/* The widget tree (the repo's vibe/android/eink/minimal_phone) and the
 * data root holding data/ and state/. Set before the view joins a window:
 * the engine starts on the first layout. */
- (instancetype)initWithFrame:(NSRect)frame resources:(NSString *)resources
                   widgetRoot:(NSString *)widgetRoot documents:(NSString *)documents;
@property(nonatomic, readonly) BOOL ready;
/* Back, as Escape is on every host. */
- (void)goBack;
@end
