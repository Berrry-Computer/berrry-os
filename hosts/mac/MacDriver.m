/* A scripted test driver for the Mac host: BERRRY_MAC_DRIVE=<file> plays
 * one command per line through the real AppKit path (synthesized NSEvents
 * sent to the window, so BerrryMacView's mouse/key/scroll handlers run as
 * they do for a person) and captures the window to PNG. It needs no
 * Accessibility or Screen Recording grant: everything stays inside this
 * process. Off unless the variable is set.
 *
 *   wait MS                 sleep (the run loop keeps running)
 *   click X Y [MS]          left click, window points from the top left; then
 *                           wait MS (default 120)
 *   drag X1 Y1 X2 Y2 [MS]   press, move in steps over MS (default 300), release
 *   hold X1 Y1 X2 Y2 MS     press, move over 300 ms, keep holding MS, release
 *   type TEXT               one keyDown per character (rest of the line)
 *   key NAME                Enter Escape Backspace Tab Up Down Left Right
 *   ctrl C                  ctrl+letter (the terminal's ^C)
 *   keydown NAME / keyup NAME  a key's press or release alone (a game holding
 *                           it); NAME as for key, or F1-F12, Space, a letter
 *   keyhold NAME MS         press, auto-repeat every 50 ms, release after MS
 *   move X Y                the pointer moves there, no button (hover)
 *   cursor X Y              print whether the Mac pointer is hidden there
 *   rclick X Y [MS]         right button down, up after MS (default 120)
 *   scroll X Y DX DY [N]    a trackpad scroll gesture of N steps (default 8)
 *   pinch X Y SCALE [N]     trackpad magnify to SCALE over N steps
 *   resize W H              content size in points
 *   fullscreen              toggle macOS full screen (the green button)
 *   shot PATH               the window as a PNG (what the window server shows)
 *   layershot PATH          the view's layer tree rendered in process
 *   shots PREFIX N MS       N shots, MS apart: PREFIX-0.png ... (an animation)
 *   open SPEC               berrry://SPEC (a deep link, as from another app)
 *   menu TITLE              perform the menu item with that title
 *   log TEXT                print a marker on stdout
 *   source PATH             the commands in PATH, read when this line is
 *                           reached (a test writes them after reading an
 *                           earlier shot); a missing file is waited for, 30 s
 *   quit                    Cmd-Q (state is saved)
 */
#import <AppKit/AppKit.h>
#import <IOSurface/IOSurface.h>
#import "BerrryMacView.h"
#import "MacDriver.h"
#import "../ios/Runtime.h"
#import "../ios/LayerPresenter.h"

@interface BerrryMacDriver : NSObject
@property(nonatomic, strong) NSArray<NSString *> *lines;
@property(nonatomic) NSUInteger next;
@property(nonatomic) int sourceWaits;
@property(nonatomic, weak) NSWindow *window;
@property(nonatomic, weak) BerrryMacView *view;
@end

static BerrryMacDriver *driver;

static NSPoint window_point(NSWindow *window, double x, double y) {
    NSRect content = [window contentRectForFrameRect:window.frame];
    // Window coordinates: origin bottom left of the window frame.
    NSRect frameInWindow = [window convertRectFromScreen:content];
    return NSMakePoint(frameInWindow.origin.x + x, frameInWindow.origin.y + frameInWindow.size.height - y);
}

@implementation BerrryMacDriver

- (void)mouse:(NSEventType)type x:(double)x y:(double)y {
    NSEvent *event = [NSEvent mouseEventWithType:type location:window_point(self.window, x, y)
        modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:self.window.windowNumber
        context:nil eventNumber:0 clickCount:1 pressure:type == NSEventTypeLeftMouseUp ? 0 : 1];
    [self.window sendEvent:event];
}

- (void)key:(NSString *)chars code:(unsigned short)code mods:(NSEventModifierFlags)mods {
    [self key:chars code:code mods:mods type:NSEventTypeKeyDown repeat:NO];
}
- (void)key:(NSString *)chars code:(unsigned short)code mods:(NSEventModifierFlags)mods
       type:(NSEventType)type repeat:(BOOL)repeat {
    NSEvent *event = [NSEvent keyEventWithType:type location:NSZeroPoint modifierFlags:mods
        timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:self.window.windowNumber context:nil
        characters:chars charactersIgnoringModifiers:chars isARepeat:repeat keyCode:code];
    [self.window sendEvent:event];
}

/* keydown/keyup/keyhold names: (Mac key code, characters). */
static BOOL named_key(NSString *name, unsigned short *code, NSString **chars) {
    static NSDictionary *codes, *texts;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        unichar f[12];
        for (int i = 0; i < 12; i++) f[i] = (unichar)(NSF1FunctionKey + i);
        codes = @{@"Enter": @36, @"Escape": @53, @"Backspace": @51, @"Tab": @48, @"Space": @49,
                  @"Left": @123, @"Right": @124, @"Down": @125, @"Up": @126,
                  @"F1": @122, @"F2": @120, @"F3": @99, @"F4": @118, @"F5": @96, @"F6": @97,
                  @"F7": @98, @"F8": @100, @"F9": @101, @"F10": @109, @"F11": @103, @"F12": @111};
        NSMutableDictionary *t = [@{@"Enter": @"\r", @"Escape": @"\x1b", @"Backspace": @"\x7f", @"Tab": @"\t",
            @"Space": @" ", @"Left": [NSString stringWithFormat:@"%C", (unichar)NSLeftArrowFunctionKey],
            @"Right": [NSString stringWithFormat:@"%C", (unichar)NSRightArrowFunctionKey],
            @"Down": [NSString stringWithFormat:@"%C", (unichar)NSDownArrowFunctionKey],
            @"Up": [NSString stringWithFormat:@"%C", (unichar)NSUpArrowFunctionKey]} mutableCopy];
        for (int i = 0; i < 12; i++) t[[NSString stringWithFormat:@"F%d", i + 1]] = [NSString stringWithCharacters:&f[i] length:1];
        texts = t;
    });
    NSNumber *c = codes[name];
    if (c) { *code = c.unsignedShortValue; *chars = texts[name]; return YES; }
    // One letter or digit: its US-layout key code.
    static const char *order = "asdfhgzxcv\001bqweryt123465=97-80]ou[ip\001lj'k;\\,/nm.";
    if (name.length == 1) {
        char ch = (char)tolower([name characterAtIndex:0]);
        for (int i = 0; order[i]; i++) if (order[i] == ch) { *code = (unsigned short)i; *chars = name.lowercaseString; return YES; }
    }
    return NO;
}

/* Steps spread over ms, then `then` runs. */
- (void)steps:(int)n every:(double)ms do:(void (^)(int i))step then:(dispatch_block_t)then {
    __block int i = 0;
    __block void (^tick)(void);
    __weak typeof(self) weak = self;
    void (^body)(void) = ^{
        if (!weak) return;
        if (i < n) { step(i++); dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(ms * NSEC_PER_MSEC)),
                                              dispatch_get_main_queue(), tick); }
        else { tick = nil; then(); }
    };
    tick = body;
    body();
}

- (void)scrollAt:(double)x y:(double)y dx:(double)dx dy:(double)dy phase:(int)phase {
    NSPoint p = [self.window convertPointToScreen:window_point(self.window, x, y)];
    CGFloat screenH = NSScreen.screens.firstObject.frame.size.height;
    CGEventRef cg = CGEventCreateScrollWheelEvent2(NULL, kCGScrollEventUnitPixel, 2, (int32_t)dy, (int32_t)dx, 0);
    CGEventSetLocation(cg, CGPointMake(p.x, screenH - p.y));
    CGEventSetIntegerValueField(cg, kCGScrollWheelEventIsContinuous, 1);
    CGEventSetIntegerValueField(cg, kCGScrollWheelEventScrollPhase, phase);
    NSEvent *event = [NSEvent eventWithCGEvent:cg];
    CFRelease(cg);
    [self.view scrollWheel:event];
}

- (void)shot:(NSString *)path {
    CGImageRef image = NULL;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    // This process's own window: no Screen Recording grant needed.
    image = CGWindowListCreateImage(CGRectNull, kCGWindowListOptionIncludingWindow,
                                    (CGWindowID)self.window.windowNumber,
                                    kCGWindowImageBoundsIgnoreFraming | kCGWindowImageBestResolution);
#pragma clang diagnostic pop
    if (!image) { printf("drive: shot failed %s\n", path.UTF8String); return; }
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:image];
    CGImageRelease(image);
    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    [png writeToFile:path atomically:YES];
    printf("drive: shot %s %ldx%ld\n", path.UTF8String, (long)rep.pixelsWide, (long)rep.pixelsHigh);
}

/* The view's layer tree (base raster + Core Animation layers) as AppKit
 * renders it, for when the window server will not hand this process its
 * own window (no Screen Recording grant gives a blank image on some macOS
 * versions). */
static void swap_iosurfaces(CALayer *layer, NSMutableArray *swapped) {
    id contents = layer.contents;
    if (contents && CFGetTypeID((__bridge CFTypeRef)contents) == IOSurfaceGetTypeID()) {
        IOSurfaceRef io = (__bridge IOSurfaceRef)contents;
        IOSurfaceLock(io, kIOSurfaceLockReadOnly, NULL);
        size_t w = IOSurfaceGetWidth(io), h = IOSurfaceGetHeight(io);
        CGColorSpaceRef colors = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGContextRef bc = CGBitmapContextCreate(IOSurfaceGetBaseAddress(io), w, h, 8,
            IOSurfaceGetBytesPerRow(io), colors,
            (CGBitmapInfo)kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
        CGImageRef copy = bc ? CGBitmapContextCreateImage(bc) : NULL;
        if (bc) CGContextRelease(bc);
        CGColorSpaceRelease(colors);
        IOSurfaceUnlock(io, kIOSurfaceLockReadOnly, NULL);
        if (copy) {
            [swapped addObject:@[layer, contents]];
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            layer.contents = (__bridge_transfer id)copy;
            [CATransaction commit];
        }
    }
    for (CALayer *sub in layer.sublayers) swap_iosurfaces(sub, swapped);
}

- (void)layerShot:(NSString *)path {
    NSView *view = self.view;
    CGFloat s = self.window.backingScaleFactor;
    size_t w = (size_t)(view.bounds.size.width * s), h = (size_t)(view.bounds.size.height * s);
    CGColorSpaceRef colors = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef c = CGBitmapContextCreate(NULL, w, h, 8, w * 4, colors, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
    CGColorSpaceRelease(colors);
    CGContextTranslateCTM(c, 0, h);
    CGContextScaleCTM(c, s, -s);
    // renderInContext ignores zPosition (the presenter's stacking order) and
    // draws sublayers in array order: put the array in z order first. The
    // screen does not change, it already stacks by zPosition.
    for (CALayer *container in view.layer.sublayers) {
        NSArray *sorted = [container.sublayers sortedArrayUsingComparator:^NSComparisonResult(CALayer *a, CALayer *b) {
            return a.zPosition < b.zPosition ? NSOrderedAscending : a.zPosition > b.zPosition ? NSOrderedDescending : NSOrderedSame;
        }];
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        container.sublayers = sorted;
        [CATransaction commit];
    }
    // renderInContext draws CGImage contents only: a GL layer's IOSurface
    // (LayerGLAngle.m) is swapped for a copy of its pixels while it renders.
    NSMutableArray *swapped = [NSMutableArray array];
    swap_iosurfaces(view.layer, swapped);
    [view.layer renderInContext:c];
    for (NSArray *pair in swapped) ((CALayer *)pair[0]).contents = pair[1];
    CGImageRef image = CGBitmapContextCreateImage(c);
    CGContextRelease(c);
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:image];
    CGImageRelease(image);
    [[rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:path atomically:YES];
    printf("drive: layershot %s %zux%zu layers=%d flipped=%d sub=%lu\n", path.UTF8String, w, h,
           berrry_layer_presenter_live(), view.layer.geometryFlipped, (unsigned long)view.layer.sublayers.count);
}

- (void)after:(double)ms {
    __weak typeof(self) weak = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(ms * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{ [weak step]; });
}

- (void)step {
    while (self.next < self.lines.count) {
        NSString *line = [self.lines[self.next++] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
        if (!line.length || [line hasPrefix:@"#"]) continue;
        NSRange space = [line rangeOfString:@" "];
        NSString *cmd = space.location == NSNotFound ? line : [line substringToIndex:space.location];
        NSString *rest = space.location == NSNotFound ? @"" : [line substringFromIndex:space.location + 1];
        NSArray<NSString *> *a = [rest componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
        double v[6] = {0};
        for (NSUInteger i = 0; i < a.count && i < 6; i++) v[i] = a[i].doubleValue;
        printf("drive: %s\n", line.UTF8String);
        if ([cmd isEqual:@"wait"]) { [self after:v[0]]; return; }
        if ([cmd isEqual:@"fullscreen"]) {
            // The green button: enter or leave macOS full screen (animated,
            // so give it time before the next shot).
            [self.window toggleFullScreen:nil];
            [self after:1500]; return;
        }
        if ([cmd isEqual:@"click"]) {
            [self mouse:NSEventTypeLeftMouseDown x:v[0] y:v[1]];
            [self mouse:NSEventTypeLeftMouseUp x:v[0] y:v[1]];
            [self after:a.count > 2 ? v[2] : 120]; return;
        }
        if ([cmd isEqual:@"drag"] || [cmd isEqual:@"hold"]) {
            BOOL hold = [cmd isEqual:@"hold"];
            double ms = hold ? 300 : (a.count > 4 ? v[4] : 300);
            int n = MAX(4, (int)(ms / 16));
            double x1 = v[0], y1 = v[1], x2 = v[2], y2 = v[3], holdMs = hold ? v[4] : 0;
            [self mouse:NSEventTypeLeftMouseDown x:x1 y:y1];
            __weak typeof(self) weak = self;
            [self steps:n every:ms / n do:^(int i) {
                double t = (i + 1.0) / n;
                [weak mouse:NSEventTypeLeftMouseDragged x:x1 + (x2 - x1) * t y:y1 + (y2 - y1) * t];
            } then:^{
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(holdMs * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                    [weak mouse:NSEventTypeLeftMouseUp x:x2 y:y2];
                    [weak after:120];
                });
            }];
            return;
        }
        if ([cmd isEqual:@"type"]) {
            for (NSUInteger i = 0; i < rest.length; i++)
                [self key:[rest substringWithRange:NSMakeRange(i, 1)] code:0 mods:0];
            [self after:120]; return;
        }
        if ([cmd isEqual:@"key"]) {
            // A press: down, then up 40 ms later (any named_key name).
            unsigned short code = 0; NSString *chars = @"";
            if (!named_key(rest, &code, &chars)) { printf("drive: unknown key %s\n", rest.UTF8String); continue; }
            [self key:chars code:code mods:0 type:NSEventTypeKeyDown repeat:NO];
            __weak typeof(self) weak = self;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 40 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
                [weak key:chars code:code mods:0 type:NSEventTypeKeyUp repeat:NO];
                [weak after:80];
            });
            return;
        }
        if ([cmd isEqual:@"keydown"] || [cmd isEqual:@"keyup"] || [cmd isEqual:@"keyhold"]) {
            NSString *name = a.count ? a[0] : @"";
            unsigned short code = 0; NSString *chars = @"";
            if (!named_key(name, &code, &chars)) { printf("drive: unknown key %s\n", name.UTF8String); continue; }
            if ([cmd isEqual:@"keyhold"]) {
                double ms = a.count > 1 ? v[1] : 500;
                int n = (int)(ms / 50);
                [self key:chars code:code mods:0 type:NSEventTypeKeyDown repeat:NO];
                __weak typeof(self) weak = self;
                [self steps:n every:50 do:^(int i) { (void)i;
                    [weak key:chars code:code mods:0 type:NSEventTypeKeyDown repeat:YES];
                } then:^{
                    [weak key:chars code:code mods:0 type:NSEventTypeKeyUp repeat:NO];
                    [weak after:120];
                }];
                return;
            }
            [self key:chars code:code mods:0 type:[cmd isEqual:@"keyup"] ? NSEventTypeKeyUp : NSEventTypeKeyDown repeat:NO];
            [self after:60]; return;
        }
        if ([cmd isEqual:@"move"]) {
            // The window hands a real move to the tracking area's owner, a
            // synthesized one to no one: give it to the view.
            NSEvent *event = [NSEvent mouseEventWithType:NSEventTypeMouseMoved location:window_point(self.window, v[0], v[1])
                modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:self.window.windowNumber
                context:nil eventNumber:0 clickCount:0 pressure:0];
            [self.view mouseMoved:event];
            [self after:30]; return;
        }
        if ([cmd isEqual:@"cursor"]) {
            NSPoint p = [self.view convertPoint:window_point(self.window, v[0], v[1]) fromView:nil];
            printf("cursor %g %g: %s\n", v[0], v[1], [self.view hidesCursorAt:p] ? "hidden" : "shown");
            fflush(stdout);
            continue;
        }
        if ([cmd isEqual:@"rclick"]) {
            double rx = v[0], ry = v[1], ms = a.count > 2 ? v[2] : 120;
            [self mouse:NSEventTypeRightMouseDown x:rx y:ry];
            __weak typeof(self) weak = self;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(ms * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                [weak mouse:NSEventTypeRightMouseUp x:rx y:ry];
                [weak after:120];
            });
            return;
        }
        if ([cmd isEqual:@"ctrl"]) {
            unichar c = (unichar)([rest.lowercaseString characterAtIndex:0] - 'a' + 1);
            NSString *chars = [NSString stringWithCharacters:&c length:1];
            NSEvent *event = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint
                modifierFlags:NSEventModifierFlagControl timestamp:NSProcessInfo.processInfo.systemUptime
                windowNumber:self.window.windowNumber context:nil characters:chars
                charactersIgnoringModifiers:rest.lowercaseString isARepeat:NO keyCode:0];
            [self.window sendEvent:event];
            [self after:120]; return;
        }
        if ([cmd isEqual:@"scroll"]) {
            int n = a.count > 4 ? (int)v[4] : 8;
            double x = v[0], y = v[1], dx = v[2] / n, dy = v[3] / n;
            __weak typeof(self) weak = self;
            [self steps:n every:16 do:^(int i) {
                [weak scrollAt:x y:y dx:dx dy:dy phase:i == 0 ? 1 : 2];
            } then:^{
                [weak scrollAt:x y:y dx:0 dy:0 phase:4];
                [weak after:200];
            }];
            return;
        }
        if ([cmd isEqual:@"pinch"]) {
            int n = a.count > 3 ? (int)v[3] : 10;
            double x = v[0], y = v[1], per = pow(v[2], 1.0 / n);
            __weak typeof(self) weak = self;
            [self.view pinchPhase:0 magnification:0 at:NSMakePoint(x, y)];
            [self steps:n every:16 do:^(int i) {
                [weak.view pinchPhase:1 magnification:per - 1 at:NSMakePoint(x, y)];
            } then:^{
                [weak.view pinchPhase:2 magnification:0 at:NSMakePoint(x, y)];
                [weak after:200];
            }];
            return;
        }
        if ([cmd isEqual:@"resize"]) {
            [self.window setContentSize:NSMakeSize(v[0], v[1])];
            [self after:300]; return;
        }
        if ([cmd isEqual:@"shot"]) { [self shot:rest]; continue; }
        if ([cmd isEqual:@"layershot"]) { [self layerShot:rest]; continue; }
        if ([cmd isEqual:@"shots"]) {
            NSString *prefix = a[0];
            int n = (int)v[1];
            __weak typeof(self) weak = self;
            [self steps:n every:v[2] do:^(int i) {
                [weak layerShot:[NSString stringWithFormat:@"%@-%d.png", prefix, i]];
            } then:^{ [weak after:0]; }];
            return;
        }
        if ([cmd isEqual:@"open"]) {
            berrry_open_link([@"berrry://" stringByAppendingString:rest].UTF8String);
            [self after:200]; return;
        }
        if ([cmd isEqual:@"menu"]) {
            NSMenuItem *found = nil;
            for (NSMenuItem *top in NSApp.mainMenu.itemArray)
                for (NSMenuItem *it in top.submenu.itemArray)
                    if ([it.title isEqual:rest]) found = it;
            if (found) [NSApp sendAction:found.action to:found.target from:found];
            else printf("drive: no menu item %s\n", rest.UTF8String);
            [self after:200]; return;
        }
        if ([cmd isEqual:@"log"]) continue;
        if ([cmd isEqual:@"source"]) {
            NSString *text = [NSString stringWithContentsOfFile:rest encoding:NSUTF8StringEncoding error:nil];
            if (!text && self.sourceWaits++ < 300) { self.next--; [self after:100]; return; }
            self.sourceWaits = 0;
            if (!text) { printf("drive: no %s\n", rest.UTF8String); continue; }
            NSMutableArray *lines = [self.lines mutableCopy];
            [lines insertObjects:[text componentsSeparatedByString:@"\n"]
                       atIndexes:[NSIndexSet indexSetWithIndexesInRange:NSMakeRange(self.next, [text componentsSeparatedByString:@"\n"].count)]];
            self.lines = lines;
            continue;
        }
        if ([cmd isEqual:@"quit"]) {
            // From a run-loop timer, not this main-queue block: terminate
            // waits for the save in a nested run loop, and the save's reply
            // is a main-queue block that could not run under this one.
            [NSApp performSelector:@selector(terminate:) withObject:nil afterDelay:0];
            return;
        }
        printf("drive: unknown command %s\n", cmd.UTF8String);
    }
    printf("drive: done\n");
}
@end

void BerrryMacDriveStart(NSWindow *window, BerrryMacView *view) {
    NSString *path = NSProcessInfo.processInfo.environment[@"BERRRY_MAC_DRIVE"];
    if (!path.length || driver) return;
    NSString *text = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
    if (!text) { printf("drive: cannot read %s\n", path.UTF8String); return; }
    driver = [BerrryMacDriver new];
    driver.lines = [text componentsSeparatedByString:@"\n"];
    driver.window = window;
    driver.view = view;
    [driver after:1500];   // the engine's first frames
}
