#import "BerrryMacView.h"
#import <QuartzCore/QuartzCore.h>
#import "MacServices.h"
#import "../ios/Runtime.h"

@interface BerrryMacView ()
@property(nonatomic, copy) NSString *resources, *widgetRoot, *documents;
@property(nonatomic) BOOL ready, starting, mouseDown, resizePending;
@property(nonatomic) int pixelWidth, pixelHeight;
@property(nonatomic) CGFloat scale;
@property(nonatomic) double pinchScale;
@property(nonatomic, strong) CADisplayLink *displayLink;
@property(nonatomic) unsigned shownSerial;
@end

@implementation BerrryMacView

- (instancetype)initWithFrame:(NSRect)frame resources:(NSString *)resources
                   widgetRoot:(NSString *)widgetRoot documents:(NSString *)documents {
    if ((self = [super initWithFrame:frame])) {
        _resources = [resources copy];
        _widgetRoot = [widgetRoot copy];
        _documents = [documents copy];
        self.wantsLayer = YES;
        self.layerContentsRedrawPolicy = NSViewLayerContentsRedrawOnSetNeedsDisplay;
        // Until a new frame lands, a resize stretches the last one.
        self.layer.contentsGravity = kCAGravityResize;
        self.layer.magnificationFilter = kCAFilterNearest;
        self.layer.backgroundColor = NSColor.whiteColor.CGColor;
    }
    return self;
}

- (BOOL)isFlipped { return YES; }
- (BOOL)acceptsFirstResponder { return YES; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (BOOL)wantsUpdateLayer { return YES; }

/* Raster pixels for the current bounds. */
- (void)measure:(int *)width height:(int *)height scale:(CGFloat *)scale {
    CGFloat s = self.window.backingScaleFactor > 0 ? self.window.backingScaleFactor : 1;
    *scale = s;
    *width = (int)lround(self.bounds.size.width * s);
    *height = (int)lround(self.bounds.size.height * s);
}

- (void)viewDidMoveToWindow {
    [super viewDidMoveToWindow];
    if (self.window) [self startIfNeeded];
}

- (void)startIfNeeded {
    if (self.ready || self.starting || !self.window) return;
    int width, height; CGFloat scale;
    [self measure:&width height:&height scale:&scale];
    if (width < 1 || height < 1) return;
    self.starting = YES;
    self.pixelWidth = width; self.pixelHeight = height; self.scale = scale;
    self.layer.contentsScale = scale;
    for (NSString *dir in @[@"data", @"state"])
        [NSFileManager.defaultManager createDirectoryAtPath:[self.documents stringByAppendingPathComponent:dir]
                                withIntermediateDirectories:YES attributes:nil error:nil];
    BerrryMacSetUserHome(self.documents);
    berrry_set_native_handler(^id(NSString *operation, NSArray *arguments) {
        return BerrryMacServicePerform(operation, arguments);
    });
    berrry_set_native_request_handler(^(NSString *operation, NSArray *arguments, void (^completion)(NSDictionary *)) {
        completion(@{@"error": [operation stringByAppendingString:@" is not available on the Mac yet"]});
    });
    // Keys arrive as real key events: no overlay keyboard, inset 0.
    berrry_enable_native_keyboard();
    __weak typeof(self) weak = self;
    berrry_set_frame_handler(^{ weak.needsDisplay = YES; });
    if (self.widgetRoot.length) berrry_set_widget_root(self.widgetRoot.fileSystemRepresentation);
    berrry_start(self.resources.fileSystemRepresentation, self.documents.fileSystemRepresentation,
                 width, height, scale, ^(int ok) { [weak engineStarted:ok]; });
}

- (void)engineStarted:(int)ok {
    self.starting = NO;
    if (!ok) {
        NSTextField *label = [NSTextField labelWithString:@"Berrry could not start. See the log (Console.app, process Berrry)."];
        label.frame = NSInsetRect(self.bounds, 20, 20);
        label.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [self addSubview:label];
        return;
    }
    self.ready = YES;
    [self.window makeFirstResponder:self];
    // macOS 14: the same CADisplayLink as iOS, driven by this view's display.
    self.displayLink = [self displayLinkWithTarget:self selector:@selector(tick:)];
    self.displayLink.preferredFrameRateRange = CAFrameRateRangeMake(30, 30, 30);
    [self.displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    // The window may have changed size while the engine was starting.
    self.resizePending = YES;
    self.needsDisplay = YES;
}

/* ---- resize and Retina ---- */

- (void)setFrameSize:(NSSize)size {
    [super setFrameSize:size];
    if (!self.ready) { [self startIfNeeded]; return; }
    // During a live resize, at most once per display-link tick (tick:).
    self.resizePending = YES;
    if (!self.inLiveResize) [self applyResize];
}
- (void)viewDidEndLiveResize {
    [super viewDidEndLiveResize];
    [self applyResize];
}
- (void)viewDidChangeBackingProperties {
    [super viewDidChangeBackingProperties];
    self.layer.contentsScale = self.window.backingScaleFactor;
    self.resizePending = YES;
    [self applyResize];
}
- (void)applyResize {
    if (!self.ready || !self.resizePending) return;
    self.resizePending = NO;
    int width, height; CGFloat scale;
    [self measure:&width height:&height scale:&scale];
    if (width < 1 || height < 1) return;
    if (width == self.pixelWidth && height == self.pixelHeight && scale == self.scale) return;
    self.pixelWidth = width; self.pixelHeight = height; self.scale = scale;
    // The engine resizes on its thread; until it commits, the layer
    // stretches the previous frame to the new bounds.
    berrry_resize(width, height, scale);
}

/* ---- frames ---- */

- (void)tick:(CADisplayLink *)link {
    if (self.resizePending) [self applyResize];
    int wants = 0;
    (void)berrry_host_frame(&wants);
    berrry_tick();
    // Full rate while layers animate or the button is down, 30 at rest.
    float fps = (wants || self.mouseDown) ? 120 : 30;
    if (link.preferredFrameRateRange.preferred != fps)
        link.preferredFrameRateRange = CAFrameRateRangeMake(fps > 30 ? 60 : 30, fps, fps);
}

/* The committed frame (RGBA32, bytes R,G,B,A, alpha unused) becomes the
 * layer's contents. CGBitmapContextCreateImage copies, so the frame lock is
 * held for one memcpy, never across Core Animation. */
- (void)updateLayer {
    if (!self.ready) return;
    const uint32_t *pixels; int width, height;
    if (!berrry_frame_lock(&pixels, &width, &height)) { berrry_frame_unlock(); return; }
    CGColorSpaceRef colors = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef bitmap = CGBitmapContextCreate((void *)pixels, width, height, 8, (size_t)width * 4, colors,
        (CGBitmapInfo)kCGImageAlphaNoneSkipLast | kCGBitmapByteOrderDefault);
    CGImageRef image = bitmap ? CGBitmapContextCreateImage(bitmap) : NULL;
    berrry_frame_unlock();
    if (bitmap) CGContextRelease(bitmap);
    CGColorSpaceRelease(colors);
    if (!image) return;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.layer.contents = (__bridge id)image;
    [CATransaction commit];
    CGImageRelease(image);
}

/* ---- mouse: one finger ---- */

- (void)pixelPoint:(NSEvent *)event x:(int *)x y:(int *)y {
    NSPoint p = [self convertPoint:event.locationInWindow fromView:nil];
    double sx = self.bounds.size.width > 0 ? self.pixelWidth / self.bounds.size.width : 1;
    double sy = self.bounds.size.height > 0 ? self.pixelHeight / self.bounds.size.height : 1;
    *x = (int)lround(fmax(0, fmin(self.bounds.size.width, p.x)) * sx);
    *y = (int)lround(fmax(0, fmin(self.bounds.size.height, p.y)) * sy);
}
- (void)finger:(NSEvent *)event phase:(int)phase {
    if (!self.ready) return;
    int x, y;
    [self pixelPoint:event x:&x y:&y];
    // env.touches(): the mouse is finger 1 while the button is down.
    int ids[1] = {1}, xs[1] = {x}, ys[1] = {y};
    berrry_fingers(ids, xs, ys, phase <= 1 ? 1 : 0);
    self.mouseDown = phase <= 1;
    berrry_touch(phase, x, y);
}
- (void)mouseDown:(NSEvent *)event {
    [self.window makeFirstResponder:self];
    if (self.mouseDown) [self finger:event phase:3];   // a lost mouseUp
    [self finger:event phase:0];
}
- (void)mouseDragged:(NSEvent *)event { if (self.mouseDown) [self finger:event phase:1]; }
- (void)mouseUp:(NSEvent *)event { if (self.mouseDown) [self finger:event phase:2]; }

/* ---- trackpad pinch ---- */

- (void)magnifyWithEvent:(NSEvent *)event {
    if (!self.ready) return;
    int x, y;
    [self pixelPoint:event x:&x y:&y];
    NSEventPhase p = event.phase;
    if (p & NSEventPhaseBegan) {
        self.pinchScale = 1 + event.magnification;
        berrry_pinch(0, 1, x, y);
        berrry_pinch(1, self.pinchScale, x, y);
    } else if (p & NSEventPhaseChanged) {
        self.pinchScale *= 1 + event.magnification;
        berrry_pinch(1, self.pinchScale, x, y);
    } else if (p & NSEventPhaseEnded) {
        berrry_pinch(2, self.pinchScale, x, y);
    } else if (p & NSEventPhaseCancelled) {
        berrry_pinch(3, self.pinchScale, x, y);
    }
}

/* ---- keys ---- */

/* The names hosts/ios/KeyboardInput.m sends for keys that type no text. */
static NSString *special_key(NSEvent *event) {
    BOOL shift = (event.modifierFlags & NSEventModifierFlagShift) != 0;
    switch (event.keyCode) {
        case 53: return @"Escape";
        case 36: case 76: return @"Enter";
        case 51: return @"Backspace";
        case 117: return @"delete";
        case 48: return shift ? @"BackTab" : @"Tab";
        case 123: return @"ArrowLeft";
        case 124: return @"ArrowRight";
        case 125: return @"ArrowDown";
        case 126: return @"ArrowUp";
        case 115: return @"home";
        case 119: return @"end";
        case 116: return @"pageup";
        case 121: return @"pagedown";
        default: return nil;
    }
}
- (void)keyDown:(NSEvent *)event {
    if (!self.ready) return;
    // Command shortcuts belong to the menu bar, never to JS.
    if (event.modifierFlags & NSEventModifierFlagCommand) { [super keyDown:event]; return; }
    NSString *special = special_key(event);
    if (special) { berrry_key(special.UTF8String, ""); return; }
    NSString *text = event.characters;
    if (!text.length) return;
    // Control characters (ctrl+letter) carry no text a field can take.
    unichar c = [text characterAtIndex:0];
    if (c < 0x20 || (c >= 0xF700 && c <= 0xF8FF)) return;
    NSString *name = event.charactersIgnoringModifiers.length ? event.charactersIgnoringModifiers : text;
    berrry_key(name.UTF8String, text.UTF8String);
}

- (void)goBack {
    if (self.ready) berrry_key("Escape", "");
}

- (void)dealloc { [self.displayLink invalidate]; }
@end
