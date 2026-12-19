#import "BerrryMacView.h"
#import <QuartzCore/QuartzCore.h>
#import "MacServices.h"
#import "../ios/Runtime.h"
#import "../ios/LayerPresenter.h"

@interface BerrryMacView ()
@property(nonatomic, copy) NSString *resources, *widgetRoot, *documents;
@property(nonatomic) BOOL ready, starting, mouseDown, resizePending;
@property(nonatomic) int pixelWidth, pixelHeight;
@property(nonatomic) CGFloat scale;
@property(nonatomic) double pinchScale;
@property(nonatomic) BOOL dragging;
@property(nonatomic) double dragX, dragY, dragX0, dragY0;
@property(nonatomic, strong) CADisplayLink *displayLink;
@property(nonatomic, strong) NSTimer *backupTimer;
@property(nonatomic) CFTimeInterval lastTick;
@property(nonatomic, strong) BerrryLayerPresenter *layerPresenter;
@property(nonatomic) unsigned shownSerial;
@property(nonatomic) NSEventModifierFlags deskFlags;
@end

/* env.desktopInput (hosts/ios/Runtime.m): key releases, modifiers, hover and
 * the other buttons, next to the taps the engine already gets. */
void berrry_mac_desk_key(int down, int repeat, int mods, const char *code, const char *key, const char *text);
void berrry_mac_desk_pointer(int type, int button, int down, int x, int y, int mods);
double berrry_mac_desk_age(void);
static int desk_mods(NSEventModifierFlags f) {
    return ((f & NSEventModifierFlagShift) ? 1 : 0) | ((f & NSEventModifierFlagControl) ? 2 : 0) |
           ((f & NSEventModifierFlagOption) ? 4 : 0) | ((f & NSEventModifierFlagCommand) ? 8 : 0);
}
/* A Mac virtual key code as a DOM KeyboardEvent.code (the US layout's
 * physical key), the vocabulary the web host and lib/_wine.js speak. */
static const char *dom_code(unsigned short k) {
    static const char *letters[] = {
        [0] = "KeyA", [11] = "KeyB", [8] = "KeyC", [2] = "KeyD", [14] = "KeyE", [3] = "KeyF", [5] = "KeyG",
        [4] = "KeyH", [34] = "KeyI", [38] = "KeyJ", [40] = "KeyK", [37] = "KeyL", [46] = "KeyM", [45] = "KeyN",
        [31] = "KeyO", [35] = "KeyP", [12] = "KeyQ", [15] = "KeyR", [1] = "KeyS", [17] = "KeyT", [32] = "KeyU",
        [9] = "KeyV", [13] = "KeyW", [7] = "KeyX", [16] = "KeyY", [6] = "KeyZ",
        [29] = "Digit0", [18] = "Digit1", [19] = "Digit2", [20] = "Digit3", [21] = "Digit4", [23] = "Digit5",
        [22] = "Digit6", [26] = "Digit7", [28] = "Digit8", [25] = "Digit9",
        [36] = "Enter", [48] = "Tab", [49] = "Space", [51] = "Backspace", [53] = "Escape", [117] = "Delete",
        [123] = "ArrowLeft", [124] = "ArrowRight", [125] = "ArrowDown", [126] = "ArrowUp",
        [115] = "Home", [119] = "End", [116] = "PageUp", [121] = "PageDown", [114] = "Insert",
        [122] = "F1", [120] = "F2", [99] = "F3", [118] = "F4", [96] = "F5", [97] = "F6", [98] = "F7",
        [100] = "F8", [101] = "F9", [109] = "F10", [103] = "F11", [111] = "F12",
        [27] = "Minus", [24] = "Equal", [33] = "BracketLeft", [30] = "BracketRight", [42] = "Backslash",
        [41] = "Semicolon", [39] = "Quote", [50] = "Backquote", [43] = "Comma", [47] = "Period", [44] = "Slash",
        [82] = "Numpad0", [83] = "Numpad1", [84] = "Numpad2", [85] = "Numpad3", [86] = "Numpad4",
        [87] = "Numpad5", [88] = "Numpad6", [89] = "Numpad7", [91] = "Numpad8", [92] = "Numpad9",
        [65] = "NumpadDecimal", [67] = "NumpadMultiply", [69] = "NumpadAdd", [75] = "NumpadDivide",
        [78] = "NumpadSubtract", [76] = "NumpadEnter",
        [56] = "ShiftLeft", [60] = "ShiftRight", [59] = "ControlLeft", [62] = "ControlRight",
        [58] = "AltLeft", [61] = "AltRight", [55] = "MetaLeft", [54] = "MetaRight", [57] = "CapsLock",
    };
    return k < sizeof letters / sizeof letters[0] && letters[k] ? letters[k] : "";
}

/* BerrryHost.background: THEME.bg through the paper palette (paper on this
 * LCD), shown before the first frame and while a resize stretches the last
 * one. Called on the JS thread after a frame, only on change. */
static __weak BerrryMacView *g_view;
void berrry_mac_background(uint32_t abgr) {
    CGFloat r = (abgr & 0xff) / 255.0, g = ((abgr >> 8) & 0xff) / 255.0, b = ((abgr >> 16) & 0xff) / 255.0;
    dispatch_async(dispatch_get_main_queue(), ^{
        NSColor *color = [NSColor colorWithSRGBRed:r green:g blue:b alpha:1];
        g_view.layer.backgroundColor = color.CGColor;
        g_view.window.backgroundColor = color;
    });
}

/* env.hideCursorIn, on the JS thread each frame: main hears changes only. */
void berrry_mac_hide_cursor(int x, int y, int w, int h) {
    NSRect r = w > 0 && h > 0 ? NSMakeRect(x, y, w, h) : NSZeroRect;
    dispatch_async(dispatch_get_main_queue(), ^{ g_view.hiddenCursorPixels = r; });
}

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
        // Paper (#F5F0E6) until the engine reports THEME.bg (berrry_mac_background).
        self.layer.backgroundColor = [NSColor colorWithSRGBRed:0xF5 / 255.0 green:0xF0 / 255.0 blue:0xE6 / 255.0 alpha:1].CGColor;
        g_view = self;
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
    BerrryMacSetWidgetRoot(self.widgetRoot);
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
    // env.layers on Core Animation: one CALayer per layer above the raster,
    // moved by the engine's clock at the display link (VSYNC), as on iOS.
    self.layerPresenter = [[BerrryLayerPresenter alloc] initWithView:self];
    self.layerPresenter.pixelsPerPoint = self.scale;
    berrry_set_layer_presenter(self.layerPresenter);
    // macOS 14: the same CADisplayLink as iOS, driven by this view's display.
    self.displayLink = [self displayLinkWithTarget:self selector:@selector(tick:)];
    self.displayLink.preferredFrameRateRange = CAFrameRateRangeMake(30, 30, 30);
    [self.displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    self.backupTimer = [NSTimer timerWithTimeInterval:0.1 target:self selector:@selector(backupTick:) userInfo:nil repeats:YES];
    [NSRunLoop.mainRunLoop addTimer:self.backupTimer forMode:NSRunLoopCommonModes];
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
    if (self.layerPresenter && self.window.backingScaleFactor > 0)
        self.layerPresenter.pixelsPerPoint = self.window.backingScaleFactor;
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

/* The display link stops while the window is fully hidden (another
 * window on top, the display asleep). The layer clock and the JS tick must
 * not: a nav slide would stop half way and timers would not draw. A 10 Hz
 * timer stands in while the link is quiet. */
- (void)backupTick:(NSTimer *)timer {
    if (CACurrentMediaTime() - self.lastTick < 0.1) return;
    [self tick:nil];
}

- (void)tick:(CADisplayLink *)link {
    self.lastTick = CACurrentMediaTime();
    if (self.resizePending) [self applyResize];
    // The widget that hid the pointer is gone, or stopped drawing.
    if (!NSIsEmptyRect(self.hiddenCursorPixels) && berrry_mac_desk_age() > 1) self.hiddenCursorPixels = NSZeroRect;
    int wants = 0;
    (void)berrry_host_frame(&wants);
    berrry_tick();
    // Full rate while layers animate or the button is down, 30 at rest.
    float fps = (wants || self.mouseDown) ? 120 : 30;
    if (link && link.preferredFrameRateRange.preferred != fps)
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
- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    for (NSTrackingArea *area in self.trackingAreas) [self removeTrackingArea:area];
    [self addTrackingArea:[[NSTrackingArea alloc] initWithRect:NSZeroRect
        options:NSTrackingMouseMoved | NSTrackingActiveInKeyWindow | NSTrackingInVisibleRect owner:self userInfo:nil]];
}
/* A cursor rect, so AppKit shows the pointer again outside it, over other
 * windows and when the window is not key. */
- (void)setHiddenCursorPixels:(NSRect)r {
    if (NSEqualRects(r, _hiddenCursorPixels)) return;
    _hiddenCursorPixels = r;
    [self.window invalidateCursorRectsForView:self];
}
- (NSRect)hiddenCursorRect {
    NSRect r = self.hiddenCursorPixels;
    if (NSIsEmptyRect(r) || self.pixelWidth <= 0 || self.pixelHeight <= 0) return NSZeroRect;
    double sx = self.bounds.size.width / self.pixelWidth, sy = self.bounds.size.height / self.pixelHeight;
    return NSIntersectionRect(self.bounds, NSMakeRect(r.origin.x * sx, r.origin.y * sy, r.size.width * sx, r.size.height * sy));
}
- (BOOL)hidesCursorAt:(NSPoint)p { return NSPointInRect(p, [self hiddenCursorRect]); }
- (void)resetCursorRects {
    [super resetCursorRects];
    static NSCursor *none;
    if (!none) none = [[NSCursor alloc] initWithImage:[[NSImage alloc] initWithSize:NSMakeSize(16, 16)] hotSpot:NSZeroPoint];
    NSRect r = [self hiddenCursorRect];
    if (!NSIsEmptyRect(r)) [self addCursorRect:r cursor:none];
}
/* Hover and the right/middle buttons go to env.desktopInput only. */
- (void)deskPointer:(NSEvent *)event type:(int)type button:(int)button down:(int)down {
    if (!self.ready) return;
    int x, y;
    [self pixelPoint:event x:&x y:&y];
    berrry_mac_desk_pointer(type, button, down, x, y, desk_mods(event.modifierFlags));
}
- (void)mouseMoved:(NSEvent *)event { [self deskPointer:event type:1 button:0 down:0]; }
- (void)rightMouseDown:(NSEvent *)event { [self deskPointer:event type:2 button:2 down:1]; }
- (void)rightMouseUp:(NSEvent *)event { [self deskPointer:event type:2 button:2 down:0]; }
- (void)rightMouseDragged:(NSEvent *)event { [self deskPointer:event type:1 button:0 down:0]; }
- (void)otherMouseDown:(NSEvent *)event { [self deskPointer:event type:2 button:3 down:1]; }
- (void)otherMouseUp:(NSEvent *)event { [self deskPointer:event type:2 button:3 down:0]; }
- (void)otherMouseDragged:(NSEvent *)event { [self deskPointer:event type:1 button:0 down:0]; }
- (void)mouseDown:(NSEvent *)event {
    [self.window makeFirstResponder:self];
    if (self.dragging) [self endScrollDrag:YES];
    if (self.mouseDown) [self finger:event phase:3];   // a lost mouseUp
    [self finger:event phase:0];
}
- (void)mouseDragged:(NSEvent *)event { if (self.mouseDown) [self finger:event phase:1]; }
- (void)mouseUp:(NSEvent *)event { if (self.mouseDown) [self finger:event phase:2]; }

/* ---- trackpad pinch ---- */

/* phase 0 began, 1 changed (magnification is this step's delta, as AppKit
 * reports it), 2 ended, 3 cancelled; p in view points. */
- (void)pinchPhase:(int)phase magnification:(double)magnification at:(NSPoint)p {
    if (!self.ready) return;
    double sx = self.bounds.size.width > 0 ? self.pixelWidth / self.bounds.size.width : 1;
    int x = (int)lround(p.x * sx), y = (int)lround(p.y * sx);
    if (phase == 0) {
        if (self.dragging) [self endScrollDrag:YES];
        self.pinchScale = 1 + magnification;
        berrry_pinch(0, 1, x, y);
        if (magnification != 0) berrry_pinch(1, self.pinchScale, x, y);
    } else if (phase == 1) {
        self.pinchScale *= 1 + magnification;
        berrry_pinch(1, self.pinchScale, x, y);
    } else {
        berrry_pinch(phase, self.pinchScale, x, y);
    }
}
- (void)magnifyWithEvent:(NSEvent *)event {
    NSPoint p = [self convertPoint:event.locationInWindow fromView:nil];
    NSEventPhase phase = event.phase;
    if (phase & NSEventPhaseBegan) [self pinchPhase:0 magnification:event.magnification at:p];
    else if (phase & NSEventPhaseChanged) [self pinchPhase:1 magnification:event.magnification at:p];
    else if (phase & NSEventPhaseEnded) [self pinchPhase:2 magnification:0 at:p];
    else if (phase & NSEventPhaseCancelled) [self pinchPhase:3 magnification:0 at:p];
}

/* ---- scroll: a synthesized one-finger drag ----
 * Step 1 of docs/mac-berrry-os.md: a two-finger scroll (or a wheel) is a
 * finger that goes down where the pointer is and moves by the scrolled
 * distance, so every list, pager and map scrolls with no app change. The
 * gesture kernel decides what it was (drag, swipe). A scroll too short to
 * leave the tap slop is cancelled, never released: it must not tap. A wheel
 * without phases ends after 150 ms of quiet. Momentum is ignored: the
 * kernel's swipe already reads the flick's speed. */
- (void)endScrollDrag:(BOOL)cancel {
    if (!self.dragging) return;
    self.dragging = NO;
    [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(wheelIdle) object:nil];
    int ids[1] = {1}, xs[1] = {(int)self.dragX}, ys[1] = {(int)self.dragY};
    berrry_fingers(ids, xs, ys, 0);
    double moved = hypot(self.dragX - self.dragX0, self.dragY - self.dragY0);
    // 6 points: past the kernel's tapSlop (4 points + 1 px) on any scale.
    berrry_touch(cancel || moved < 6 * self.scale ? 3 : 2, (int)self.dragX, (int)self.dragY);
}
- (void)wheelIdle { [self endScrollDrag:NO]; }
- (void)scrollWheel:(NSEvent *)event {
    if (!self.ready || self.mouseDown) return;
    if (event.momentumPhase != NSEventPhaseNone) return;
    // From a real event: window coordinates. From the test driver
    // (MacDriver.m, a CGEvent with no window): screen coordinates.
    NSPoint inWindow = event.window ? event.locationInWindow
                                    : [self.window convertPointFromScreen:event.locationInWindow];
    NSPoint p = [self convertPoint:inWindow fromView:nil];
    NSEventPhase phase = event.phase;
    BOOL precise = event.hasPreciseScrollingDeltas;
    double k = precise ? self.scale : 40 * self.scale;   // a wheel line ~ 40 points
    double dx = event.scrollingDeltaX * k, dy = event.scrollingDeltaY * k;
    if (phase & (NSEventPhaseEnded | NSEventPhaseCancelled)) {
        [self endScrollDrag:(phase & NSEventPhaseCancelled) != 0];
        return;
    }
    if (!self.dragging) {
        if ((phase & NSEventPhaseMayBegin) || (dx == 0 && dy == 0)) return;
        double sx = self.bounds.size.width > 0 ? self.pixelWidth / self.bounds.size.width : 1;
        self.dragging = YES;
        self.dragX = self.dragX0 = fmax(0, fmin(self.pixelWidth - 1, p.x * sx));
        self.dragY = self.dragY0 = fmax(0, fmin(self.pixelHeight - 1, p.y * sx));
        int ids[1] = {1}, xs[1] = {(int)self.dragX}, ys[1] = {(int)self.dragY};
        berrry_fingers(ids, xs, ys, 1);
        berrry_touch(0, (int)self.dragX, (int)self.dragY);
    }
    // Natural scrolling: content follows the fingers, as a touch drag does.
    self.dragX += dx; self.dragY += dy;
    int ids[1] = {1}, xs[1] = {(int)self.dragX}, ys[1] = {(int)self.dragY};
    berrry_fingers(ids, xs, ys, 1);
    berrry_touch(1, (int)self.dragX, (int)self.dragY);
    if (phase == NSEventPhaseNone) {   // a wheel: no end event comes
        [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(wheelIdle) object:nil];
        [self performSelector:@selector(wheelIdle) withObject:nil afterDelay:0.15];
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
- (void)deskKey:(NSEvent *)event down:(int)down {
    NSString *special = special_key(event);
    NSString *key = special ?: event.charactersIgnoringModifiers ?: @"";
    NSString *text = special ? @"" : event.characters ?: @"";
    if (text.length && [text characterAtIndex:0] < 0x20) text = @"";
    berrry_mac_desk_key(down, down && event.isARepeat, desk_mods(event.modifierFlags), dom_code(event.keyCode),
                        key.UTF8String, text.UTF8String);
}
- (void)keyUp:(NSEvent *)event {
    if (!self.ready) return;
    if (event.modifierFlags & NSEventModifierFlagCommand) { [super keyUp:event]; return; }
    [self deskKey:event down:0];
}
/* Shift, Control, Option alone: a modifier key's down or up. */
- (void)flagsChanged:(NSEvent *)event {
    [super flagsChanged:event];
    if (!self.ready) return;
    NSEventModifierFlags now = event.modifierFlags, was = self.deskFlags;
    self.deskFlags = now;
    NSEventModifierFlags bit = 0;
    switch (event.keyCode) {
        case 56: case 60: bit = NSEventModifierFlagShift; break;
        case 59: case 62: bit = NSEventModifierFlagControl; break;
        case 58: case 61: bit = NSEventModifierFlagOption; break;
        case 55: case 54: bit = NSEventModifierFlagCommand; break;
        default: return;
    }
    if ((now & bit) == (was & bit)) return;
    berrry_mac_desk_key((now & bit) != 0, 0, desk_mods(now), dom_code(event.keyCode), "", "");
}
- (void)keyDown:(NSEvent *)event {
    if (!self.ready) return;
    // Command shortcuts belong to the menu bar, never to JS.
    if (event.modifierFlags & NSEventModifierFlagCommand) { [super keyDown:event]; return; }
    [self deskKey:event down:1];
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

- (void)dealloc { [self.displayLink invalidate]; [self.backupTimer invalidate]; }
@end
