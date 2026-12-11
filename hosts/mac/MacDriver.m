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
 *   scroll X Y DX DY [N]    a trackpad scroll gesture of N steps (default 8)
 *   pinch X Y SCALE [N]     trackpad magnify to SCALE over N steps
 *   resize W H              content size in points
 *   shot PATH               the window as a PNG (what the window server shows)
 *   layershot PATH          the view's layer tree rendered in process
 *   shots PREFIX N MS       N shots, MS apart: PREFIX-0.png ... (an animation)
 *   open SPEC               berrry://SPEC (a deep link, as from another app)
 *   menu TITLE              perform the menu item with that title
 *   log TEXT                print a marker on stdout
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
    NSEvent *event = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint modifierFlags:mods
        timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:self.window.windowNumber context:nil
        characters:chars charactersIgnoringModifiers:chars isARepeat:NO keyCode:code];
    [self.window sendEvent:event];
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
            NSDictionary *codes = @{@"Enter": @36, @"Escape": @53, @"Backspace": @51, @"Tab": @48,
                                    @"Left": @123, @"Right": @124, @"Down": @125, @"Up": @126};
            NSDictionary *chars = @{@"Enter": @"\r", @"Escape": @"\x1b", @"Backspace": @"\x7f", @"Tab": @"\t",
                                    @"Left": @"", @"Right": @"", @"Down": @"", @"Up": @""};
            NSNumber *code = codes[rest];
            if (code) [self key:chars[rest] code:code.unsignedShortValue mods:0];
            [self after:120]; return;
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
