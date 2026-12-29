#import <UIKit/UIKit.h>
#import <AVFoundation/AVFoundation.h>
#import "Runtime.h"
#import "NativeServices.h"
#import "OpenIn.h"
#import "VirtualPaths.h"
#import "CommandJob.h"
// engine/util.c; engine.h is not for a UIKit file.
int berrry_ensure_git_identity(const char *config_path, const char *device_label);
#import "CommandJS.h"
#import "CommandWasi.h"
#import "CommandRipgrep.h"
#import "CommandGh.h"
#import "CommandLinux.h"
#import "CommandTestbed.h"
void BerrryRegisterFdsCommand(void);   // CommandFds.m
void BerrryRegisterSshCommands(void);  // CommandSsh.m
#import "CommandDevTools.h"
#import "CommandNode.h"
#import "MapTestFixture.h"
#import "KeyboardInput.h"
#import "LayerPresenter.h"
#import "WidgetSurface.h"
#import "SpotlightSessions.h"
#include <dlfcn.h>
#include <mach/mach.h>
#include <pthread.h>

@interface BerrryView : UIView <UIGestureRecognizerDelegate>
@property(nonatomic,strong) BerrryNativeServices *nativeServices;
@property(nonatomic,strong) BerrryKeyboardInput *keyboardInput;
@property(nonatomic) BOOL keyboardRequested;
@property(nonatomic,copy) NSString *keyboardMode;
@property(nonatomic,copy) NSString *keyboardContext;
@property(nonatomic) int pixelWidth;
@property(nonatomic) int pixelHeight;
@property(nonatomic) BOOL ready;
@property(nonatomic) BOOL fingerDown;
@property(nonatomic,weak) UITouch *primaryTouch;
// Set once berrry_start fails: later layout passes resize it, never retry.
@property(nonatomic,strong) UILabel *startErrorLabel;
@property(nonatomic,strong) CADisplayLink *displayLink;
@property(nonatomic,strong) BerrryLayerPresenter *layerPresenter;
@property(nonatomic,strong) NSArray *zoneElements;
@property(nonatomic,copy) NSString *zoneSignature;
// Called when the canvas's top/bottom edge color changes, so the status bar
// strip and home-indicator strip outside the safe area match the screen.
@property(nonatomic,copy) void (^edgeColorsChanged)(UIColor *top, UIColor *bottom);
@property(nonatomic) uint32_t topEdge;
@property(nonatomic) uint32_t bottomEdge;
@end
#include <QuartzCore/QuartzCore.h>
// BERRRY_TRACE_FRAMES=1: one line per slow step (>4ms) plus a once-a-second
// summary in Documents/trace.log, to find where a janky gesture spends its
// time (ios-deploy --download=/Documents/trace.log pulls it).
static int g_trace = -1;
static FILE *g_trace_file;
static int g_trace_phase;
static double g_trace_t0, g_trace_sum[4];
static int g_trace_n[4], g_trace_slow;
static int trace_on(void) {
    if (g_trace < 0) {
        g_trace = getenv("BERRRY_TRACE_FRAMES") != NULL;
        NSString *path = [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/trace.log"];
        if (g_trace) g_trace_file = fopen(path.fileSystemRepresentation, "w");
        if (g_trace_file) setvbuf(g_trace_file, NULL, _IOLBF, 0);
        else g_trace_file = stderr;
        // The engine reports on stdout (navigate_ms=...); keep it next to the
        // trace, since there is no console without a debugger attached.
        NSString *out = [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/stdout.log"];
        if (g_trace && freopen(out.fileSystemRepresentation, "w", stdout)) setvbuf(stdout, NULL, _IOLBF, 0);
    }
    return g_trace;
}
static void trace_step(int kind, double ms) {
    static const char *names[4] = {"touch", "tick", "draw", "frame"};
    g_trace_sum[kind] += ms; g_trace_n[kind]++;
    if (ms > 4) {
        g_trace_slow++;
        fprintf(g_trace_file, "berrry-trace slow %s%s %.1fms\n", names[kind],
                kind ? "" : (const char *[]){"-down", "-move", "-up", "-cancel"}[g_trace_phase & 3], ms);
    }
    double now = CACurrentMediaTime();
    if (now - g_trace_t0 < 1) return;
    fprintf(g_trace_file, "berrry-trace 1s: touch %d/%.0fms tick %d/%.0fms draw %d/%.0fms link %d slow %d\n",
            g_trace_n[0], g_trace_sum[0], g_trace_n[1], g_trace_sum[1], g_trace_n[2], g_trace_sum[2],
            g_trace_n[3], g_trace_slow);
    memset(g_trace_sum, 0, sizeof g_trace_sum); memset(g_trace_n, 0, sizeof g_trace_n);
    g_trace_slow = 0; g_trace_t0 = now;
}
@implementation BerrryView {
    uint32_t _rasterTop, _rasterBottom;      // the raster's left edge, first and last row
    BerrryEdge _layerTop, _layerBottom;      // the layers over it (LayerPresenter.h)
    BOOL _hasRaster;
}
- (instancetype)initWithFrame:(CGRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.backgroundColor = UIColor.whiteColor;
        // A second finger feeds the pinch recognizer; touches: follows only
        // the first, and the recognizer cancels it once it starts.
        self.multipleTouchEnabled = YES;
        UIPinchGestureRecognizer *pinch = [[UIPinchGestureRecognizer alloc] initWithTarget:self action:@selector(pinched:)];
        pinch.delegate = self;
        [self addGestureRecognizer:pinch];
        self.contentMode = UIViewContentModeRedraw;
        self.accessibilityLabel = @"Berrry OS";
        self.keyboardInput = [[BerrryKeyboardInput alloc] initWithFrame:CGRectMake(0, 0, 1, 1)];
        __weak typeof(self) weak = self;
        self.keyboardInput.keyHandler = ^(NSString *key, NSString *text) {
            if (!weak.ready) return;
            berrry_key(key.UTF8String, text.UTF8String);
        };
        [self addSubview:self.keyboardInput];
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(keyboardFrame:) name:UIKeyboardWillChangeFrameNotification object:nil];
    }
    return self;
}
- (void)dealloc { [NSNotificationCenter.defaultCenter removeObserver:self]; [self.displayLink invalidate]; }
- (void)keyboardFrame:(NSNotification *)notification {
    CGRect screen = [notification.userInfo[UIKeyboardFrameEndUserInfoKey] CGRectValue];
    CGRect frame = [self convertRect:screen fromView:nil];
    CGRect overlap = CGRectIntersection(self.bounds, frame);
    // A floating iPad keyboard does not reserve the bottom of the canvas.
    BOOL docked = !CGRectIsNull(overlap) && CGRectGetMaxY(overlap) >= CGRectGetMaxY(self.bounds)-1 && overlap.size.width >= self.bounds.size.width*.8;
    berrry_set_keyboard_inset(docked ? (int)lround(overlap.size.height*self.contentScaleFactor) : 0);
}
- (void)syncKeyboard {
    NSString *context = [NSString stringWithFormat:@"%s\n%s", berrry_route(), berrry_keyboard_owner()];
    if (![context isEqual:self.keyboardContext]) [self.keyboardInput cancelComposition];
    self.keyboardContext = context;
    BOOL wanted = berrry_native_keyboard_visible();
    NSString *mode = [NSString stringWithUTF8String:berrry_native_keyboard_mode()];
    // Do not steal focus back from native overlays or a system picker each tick.
    if (wanted && (!self.keyboardRequested || ![mode isEqual:self.keyboardMode])) [self.keyboardInput showMode:mode];
    else if (!wanted && self.keyboardInput.isFirstResponder) { [self.keyboardInput resignFirstResponder]; [self becomeFirstResponder]; }
    self.keyboardRequested = wanted; self.keyboardMode = mode;
}
- (NSArray *)accessibilityElements {
    NSMutableString *signature = [NSMutableString string];
    for (int i = 0; i < berrry_zone_count(); i++) {
        int x, y, w, h;
        const char *name = berrry_zone(i, &x, &y, &w, &h);
        [signature appendFormat:@"%s:%d,%d,%d,%d;", name, x, y, w, h];
    }
    // Native overlays have their own accessibility tree and visibility.
    for (UIView *view in self.subviews) [signature appendFormat:@"overlay:%p:%d;", view, view.hidden];
    if ([signature isEqualToString:self.zoneSignature]) return self.zoneElements;
    self.zoneSignature = signature;
    NSMutableArray *elements = [NSMutableArray array];
    for (int i = 0; i < berrry_zone_count(); i++) {
        int x, y, w, h;
        const char *name = berrry_zone(i, &x, &y, &w, &h);
        UIAccessibilityElement *element = [[UIAccessibilityElement alloc] initWithAccessibilityContainer:self];
        element.accessibilityIdentifier = [NSString stringWithUTF8String:name];
        element.accessibilityLabel = [NSString stringWithUTF8String:berrry_zone_label(i)];
        element.accessibilityTraits = UIAccessibilityTraitButton;
        element.accessibilityFrameInContainerSpace = CGRectMake(
            x*self.bounds.size.width/self.pixelWidth, y*self.bounds.size.height/self.pixelHeight,
            w*self.bounds.size.width/self.pixelWidth, h*self.bounds.size.height/self.pixelHeight);
        [elements addObject:element];
    }
    for (UIView *view in self.subviews) if (!view.hidden) [elements addObject:view];
    self.zoneElements = elements;
    return elements;
}
// What is under a point, as a tap would find it: a native overlay, else the
// LAST zone registered there (input.c hit_zone_at: what was drawn on top).
// The default takes the first element in drawing order, so a covered zone (a
// desktop icon under a wine window) won and the window read as occluded.
- (id)accessibilityHitTest:(CGPoint)point withEvent:(UIEvent *)event {
    NSArray *elements = [self accessibilityElements];
    for (NSInteger i = (NSInteger)elements.count - 1; i >= 0; i--) {
        id e = elements[i];
        if ([e isKindOfClass:[UIView class]]) {
            UIView *v = e;
            id hit = [v accessibilityHitTest:[self convertPoint:point toView:v] withEvent:event];
            if (hit) return hit;
        } else if (CGRectContainsPoint([e accessibilityFrameInContainerSpace], point)) return e;
    }
    return [super accessibilityHitTest:point withEvent:event];
}
- (BOOL)canBecomeFirstResponder { return YES; }
- (void)layoutSubviews {
    [super layoutSubviews];
    if (!self.window || self.bounds.size.width < 1 || self.bounds.size.height < 1) return;
    CGFloat scale = self.window.screen.scale;
    int width = (int)lround(self.bounds.size.width * scale);
    int height = (int)lround(self.bounds.size.height * scale);
    if (self.startErrorLabel) { self.startErrorLabel.frame = self.bounds; return; }
    if (self.ready) {
        if (width == self.pixelWidth && height == self.pixelHeight && scale == self.contentScaleFactor) return;
        // The engine resizes on its thread; until it commits, drawRect scales
        // the previous frame to the new bounds.
        berrry_resize(width, height, scale);
        self.pixelWidth = width; self.pixelHeight = height;
        self.contentScaleFactor = scale;
        self.zoneSignature = nil;
        self.layerPresenter.pixelsPerPoint = scale;
        [self setNeedsDisplay];
        return;
    }
    self.contentScaleFactor = scale;
    self.pixelWidth = width;
    self.pixelHeight = height;
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
#if DEBUG
    // UI tests keep their own data without resetting the installed app.
    NSString *testRun = NSProcessInfo.processInfo.environment[@"BERRRY_TEST_RUN"];
    if (testRun && [[NSUUID alloc] initWithUUIDString:testRun]) {
        // Earlier runs' fixtures pile up in Documents, which the Files picker
        // shows by name; past ~20 of them the picker grid no longer loads the
        // cells the UI tests look for. Only UUID-named fixtures match.
        NSRegularExpression *stale = [NSRegularExpression regularExpressionWithPattern:
            @"^(Audio|Transfer)-[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}(-second)?\\.(wav|txt)$" options:0 error:nil];
        for (NSString *name in [[NSFileManager defaultManager] contentsOfDirectoryAtPath:documents error:nil]) {
            if ([name containsString:testRun]) continue;
            if ([stale numberOfMatchesInString:name options:0 range:NSMakeRange(0, name.length)])
                [[NSFileManager defaultManager] removeItemAtPath:[documents stringByAppendingPathComponent:name] error:nil];
            // The import test copies its fixture into Import-<uuid>/ next to it;
            // those sort ahead of Transfer-* and push it out of the grid too.
            // Only folders holding nothing but a stale fixture go.
            if ([name hasPrefix:@"Import-"]) {
                NSString *folder = [documents stringByAppendingPathComponent:name];
                NSArray *inside = [[NSFileManager defaultManager] contentsOfDirectoryAtPath:folder error:nil];
                if (inside.count == 1 && [stale numberOfMatchesInString:inside[0] options:0 range:NSMakeRange(0, [inside[0] length])])
                    [[NSFileManager defaultManager] removeItemAtPath:folder error:nil];
            }
        }
        if ([NSProcessInfo.processInfo.environment[@"BERRRY_AUDIO_FIXTURE"] isEqual:@"1"]) {
            // Four seconds of silent 8 kHz PCM for real decoder/UI tests.
            const unsigned char header[] = {'R','I','F','F',36,250,0,0,'W','A','V','E','f','m','t',' ',16,0,0,0,1,0,1,0,64,31,0,0,128,62,0,0,2,0,16,0,'d','a','t','a',0,250,0,0};
            NSMutableData *wav = [NSMutableData dataWithBytes:header length:sizeof(header)];
            [wav increaseLengthBy:64000];
            [wav writeToFile:[documents stringByAppendingPathComponent:[NSString stringWithFormat:@"Audio-%@.wav", testRun]] atomically:YES];
            [wav writeToFile:[documents stringByAppendingPathComponent:[NSString stringWithFormat:@"Audio-%@-second.wav", testRun]] atomically:YES];
        }
        if ([NSProcessInfo.processInfo.environment[@"BERRRY_DOCUMENT_FIXTURE"] isEqual:@"1"]) {
            NSString *fixture = [documents stringByAppendingPathComponent:[NSString stringWithFormat:@"Transfer-%@.txt", testRun]];
            [@"Berrry document transfer fixture\n" writeToFile:fixture atomically:YES encoding:NSUTF8StringEncoding error:nil];
            // The export half saves into Berrry/data, which a simulator that
            // only ever ran tests (each under TestRuns/) would not have.
            [[NSFileManager defaultManager] createDirectoryAtPath:[documents stringByAppendingPathComponent:@"data"]
                withIntermediateDirectories:YES attributes:nil error:nil];
        }
        documents = [documents stringByAppendingPathComponent:[@"TestRuns" stringByAppendingPathComponent:testRun]];
    }
#endif
    for (NSString *dir in @[@"data", @"state"]) {
        [[NSFileManager defaultManager] createDirectoryAtPath:[documents stringByAppendingPathComponent:dir]
            withIntermediateDirectories:YES attributes:nil error:nil];
    }
#if DEBUG
    // A fresh test run would open app.welcome over the launcher. Tests start
    // onboarded unless they ask for the first-run flow (BERRRY_TEST_WELCOME=1).
    if (testRun && [[NSUUID alloc] initWithUUIDString:testRun] &&
        ![NSProcessInfo.processInfo.environment[@"BERRRY_TEST_WELCOME"] isEqual:@"1"]) {
        NSString *settings = [documents stringByAppendingPathComponent:@"data/settings.json"];
        if (![[NSFileManager defaultManager] fileExistsAtPath:settings])
            [@"{\"onboarded\":true}" writeToFile:settings atomically:YES encoding:NSUTF8StringEncoding error:nil];
    }
#endif
    __weak typeof(self) weak = self;
#if BERRRY_TERMINAL   // no terminal, no commands (Runtime.h)
    BerrryRegisterJSCommand();
    BerrryRegisterWasiCommands();
    BerrryRegisterRipgrepCommand();
    BerrryRegisterGhCommand();
    BerrryRegisterLinuxCommands();
    BerrryRegisterTestbedCommand();
    BerrryRegisterFdsCommand();
    BerrryRegisterSshCommands();
    BerrryRegisterDevToolCommands();
    BerrryRegisterNodeCommand();
#endif
    BerrryInstallMapTestFixture();
    self.nativeServices = [[BerrryNativeServices alloc] initWithCanvas:self];
    __weak BerrryNativeServices *services = self.nativeServices;
    berrry_set_native_handler(^id(NSString *operation, NSArray *arguments) {
        return [services perform:operation arguments:arguments];
    });
    berrry_set_native_request_handler(^(NSString *operation, NSArray *arguments, void (^completion)(NSDictionary *)) {
        if (services) [services request:operation arguments:arguments completion:completion];
        else completion(@{@"error":@"Native services unavailable"});
    });
    berrry_enable_native_keyboard();
    berrry_set_frame_handler(^{ [weak setNeedsDisplay]; });
    // A placeholder until the engine reports back, so a second layout pass
    // does not start it twice.
    self.startErrorLabel = [[UILabel alloc] initWithFrame:self.bounds];
    // Zero unless the canvas runs under the home indicator (berrry_canvas_to_bottom).
    int bottomInset = (int)lround(self.safeAreaInsets.bottom * scale);
    if (bottomInset > 0)
        setenv("BERRRY_SCREEN_SAFE_INSETS", [NSString stringWithFormat:@"0,0,0,%d", bottomInset].UTF8String, 1);
    berrry_start(NSBundle.mainBundle.resourcePath.UTF8String, documents.UTF8String,
                 self.pixelWidth, self.pixelHeight, scale, ^(int ok) { [weak engineStarted:ok]; });
}
- (void)engineStarted:(int)ok {
    UILabel *label = self.startErrorLabel;
    self.startErrorLabel = nil;
    if (!ok) {
        label.frame = self.bounds;
        label.text = @"Berrry could not start. Check the device log.";
        label.numberOfLines = 0; label.textAlignment = NSTextAlignmentCenter;
        label.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        [self addSubview:label];
        self.startErrorLabel = label;
        return;
    }
    // Home Screen widget pictures (WidgetSurface.h): once the tree is up.
    BerrryWidgetSurfaceRefresh(@"start");
    BerrrySpotlightIndexSessions();
    self.ready = YES;
    CGFloat scale = self.contentScaleFactor;
    [self becomeFirstResponder];
    // env.layers draws through Core Animation: one CALayer per layer above the raster.
    self.layerPresenter = [[BerrryLayerPresenter alloc] initWithView:self];
    self.layerPresenter.pixelsPerPoint = scale;
    _layerTop = _layerBottom = (BerrryEdge){ 0, 0, 0, 1 };
    __weak typeof(self) weak = self;
    self.layerPresenter.edgesChanged = ^(BerrryEdge top, BerrryEdge bottom) {
        typeof(self) me = weak;
        if (!me) return;
        me->_layerTop = top; me->_layerBottom = bottom;
        [me updateEdgeColors];
    };
    berrry_set_layer_presenter(self.layerPresenter);
#if DEBUG
    // UI tests open a screen without the simulator's deep-link prompt, which
    // does not always hand the link over. Same parser and limits as a link.
    NSString *testOpen = NSProcessInfo.processInfo.environment[@"BERRRY_TEST_OPEN"];
    if (testOpen.length && NSProcessInfo.processInfo.environment[@"BERRRY_TEST_RUN"])
        berrry_open_link(testOpen.UTF8String);
    NSString *testSpec = NSProcessInfo.processInfo.environment[@"BERRRY_TEST_SPEC"];
    if (testSpec.length && NSProcessInfo.processInfo.environment[@"BERRRY_TEST_RUN"])
        berrry_open_spec_for_test(testSpec.UTF8String);
    NSString *drags = NSProcessInfo.processInfo.environment[@"BERRRY_TEST_DRAGS"];
    if (drags.length) [self playDrags:drags];
#endif
    self.displayLink = [CADisplayLink displayLinkWithTarget:self selector:@selector(tick:)];
    self.displayLink.preferredFramesPerSecond = 30;
    [self.displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    [self setNeedsDisplay];
    // The engine may have committed a size from before the last layout pass.
    [self setNeedsLayout];
}
void berrry_swipe_trace(const char *what, double ms);
int berrry_swipe_trace_on(void);
#if DEBUG
// BERRRY_TEST_DRAGS="x0,y0,x1,y1,moveMs,holdMs,gapMs;..." (fractions of the
// view): page drags played through the same berrry_touch path as UIKit's, one
// sample every 1/120 s, starting 6 s after boot. For a device that cannot run
// XCUITest (UI automation needs the passcode on the device), and for drags
// whose timing must repeat exactly. Pair it with BERRRY_SWIPE_TRACE=1.
- (void)playDrags:(NSString *)script {
    NSMutableArray<NSArray<NSNumber *> *> *steps = [NSMutableArray array];
    for (NSString *part in [script componentsSeparatedByString:@";"]) {
        NSArray *f = [part componentsSeparatedByString:@","];
        if (f.count < 7) continue;
        NSMutableArray *nums = [NSMutableArray array];
        for (NSString *v in f) [nums addObject:@(v.doubleValue)];
        [steps addObject:nums];
    }
    __weak typeof(self) weak = self;
    __block NSUInteger index = 0;
    __block double t0 = 0;
    __block int phase = -1;   // -1 waiting, 0 down sent, 2 up sent
    [NSTimer scheduledTimerWithTimeInterval:6.0 repeats:NO block:^(NSTimer *boot) {
        (void)boot;
        NSTimer *timer = [NSTimer timerWithTimeInterval:1.0 / 120 repeats:YES block:^(NSTimer *t) {
            typeof(self) me = weak;
            if (!me || index >= steps.count) { [t invalidate]; return; }
            NSArray<NSNumber *> *st = steps[index];
            double now = CACurrentMediaTime() * 1000;
            double W = me.pixelWidth, H = me.pixelHeight;
            double x0 = st[0].doubleValue * W, y0 = st[1].doubleValue * H;
            double x1 = st[2].doubleValue * W, y1 = st[3].doubleValue * H;
            double move = st[4].doubleValue, hold = st[5].doubleValue, gap = st[6].doubleValue;
            if (phase < 0) {
                t0 = now; phase = 0;
                me.fingerDown = YES;
                berrry_touch(0, (int)x0, (int)y0);
                return;
            }
            double e = now - t0;
            if (phase == 0 && e <= move + hold) {
                double k = move > 0 ? fmin(1, e / move) : 1;
                berrry_touch(1, (int)lround(x0 + (x1 - x0) * k), (int)lround(y0 + (y1 - y0) * k));
            } else if (phase == 0) {
                phase = 2;
                me.fingerDown = NO;
                berrry_touch(2, (int)x1, (int)y1);
            } else if (e > move + hold + gap) {
                phase = -1; index++;
            }
        }];
        [NSRunLoop.mainRunLoop addTimer:timer forMode:NSRunLoopCommonModes];
    }];
}
#endif
- (void)tick:(CADisplayLink *)link {
    double t0 = trace_on() ? CACurrentMediaTime() : 0;
    // BERRRY_STALL_PROBE (Runtime.m): main not reaching the display link in
    // time means no tick reaches the JS thread either.
    double sp = berrry_stall_ms() ? CACurrentMediaTime() * 1000 : 0;
    if (sp) {
        static double last;
        if (last && sp - last >= berrry_stall_ms()) berrry_stall_log("main.link-gap", sp - last, NULL);
        last = sp;
    }
    // The layer clock and Core Animation run here, whatever JS is doing; JS
    // gets one tick queued for timers, press delay and software frames.
    int wants = 0;
    int shown = berrry_host_frame(&wants);
    if (sp && CACurrentMediaTime() * 1000 - sp >= berrry_stall_ms())
        berrry_stall_log("main.host-frame", CACurrentMediaTime() * 1000 - sp, NULL);
    berrry_tick();
    if (t0 && (wants || shown)) {
        // Per-frame timeline on the engine's clock (monotonic_ms), to line up
        // with navigate_ms= on stdout: when a slide frame was presented, the
        // gap since the last one, and shown (1 presented, 0 skipped/locked,
        // -1 handed to the JS thread for a software composite).
        static long long last;
        struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts);
        long long now = (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
        fprintf(g_trace_file, "berrry-trace frame t=%lld dt=%lld shown=%d\n", now, last ? now - last : 0, shown);
        last = now;
    }
    if (t0) { g_trace_n[3]++; trace_step(1, (CACurrentMediaTime() - t0) * 1000); }
    // Layer animations step on this link: full rate while they run or a finger
    // is down (a drag that pauses must not drop to 30 and lag on the next move),
    // 30 at rest.
    NSInteger top = MIN(UIScreen.mainScreen.maximumFramesPerSecond, 120);
    float fps = (wants || self.fingerDown) ? top : 30;
    // A range, not preferredFramesPerSecond: ProMotion stays at 60 for that.
    if (link.preferredFrameRateRange.preferred != fps)
        link.preferredFrameRateRange = CAFrameRateRangeMake(fps > 30 ? 60 : 30, fps, fps);
    [self syncKeyboard];
}
- (void)drawRect:(CGRect)rect {
    if (!self.ready) return;
    double t0 = trace_on() ? CACurrentMediaTime() : 0;
    // The committed frame: RGBA32 with bytes R,G,B,A (alpha unused), rows
    // packed. JS draws the next one meanwhile; the lock covers this draw only.
    const uint32_t *pixels; int width, height;
    if (!berrry_frame_lock(&pixels, &width, &height)) { berrry_frame_unlock(); return; }
    CGColorSpaceRef colors = CGColorSpaceCreateDeviceRGB();
    CGDataProviderRef provider = CGDataProviderCreateWithData(NULL, pixels,
        (size_t)width*height*4, NULL);
    CGImageRef image = CGImageCreate(width, height, 8, 32, (size_t)width*4,
        colors, (CGBitmapInfo)kCGImageAlphaNoneSkipLast | kCGBitmapByteOrderDefault,
        provider, NULL, false, kCGRenderingIntentDefault);
    CGContextRef ctx = UIGraphicsGetCurrentContext();
    CGContextSaveGState(ctx);
    CGContextTranslateCTM(ctx, 0, self.bounds.size.height);
    CGContextScaleCTM(ctx, 1, -1);
    CGContextSetInterpolationQuality(ctx, kCGInterpolationNone);
    CGContextDrawImage(ctx, self.bounds, image);
    CGContextRestoreGState(ctx);
    CGImageRelease(image); CGDataProviderRelease(provider); CGColorSpaceRelease(colors);
    [self reportEdgeColors:pixels width:width height:height];
    berrry_frame_unlock();
    if (t0) trace_step(2, (CACurrentMediaTime() - t0) * 1000);
}
static UIColor *berrry_rgba_color(uint32_t p) {
    const unsigned char *b = (const unsigned char *)&p;
    return [UIColor colorWithRed:b[0]/255.0 green:b[1]/255.0 blue:b[2]/255.0 alpha:1];
}
- (void)reportEdgeColors:(const uint32_t *)pixels width:(int)width height:(int)height {
    if (width < 1 || height < 1) return;
    // Leftmost column: headers and footers draw inside PAD, the edge is background.
    _rasterTop = pixels[0]; _rasterBottom = pixels[(size_t)(height-1)*width];
    _hasRaster = YES;
    [self updateEdgeColors];
}
static uint32_t berrry_edge_over(BerrryEdge e, uint32_t under) {
    const unsigned char *u = (const unsigned char *)&under;
    uint32_t out = 0; unsigned char *o = (unsigned char *)&out;
    o[0] = (unsigned char)lroundf(fminf(255, e.r + u[0] * e.through));
    o[1] = (unsigned char)lroundf(fminf(255, e.g + u[1] * e.through));
    o[2] = (unsigned char)lroundf(fminf(255, e.b + u[2] * e.through));
    o[3] = 255;
    return out;
}
// The raster's edge with the layers above it: an app drawn as layers leaves
// the raster white (Berrry Wine's desktop had white strips around it).
- (void)updateEdgeColors {
    if (!self.edgeColorsChanged || !_hasRaster) return;
    uint32_t top = berrry_edge_over(_layerTop, _rasterTop), bottom = berrry_edge_over(_layerBottom, _rasterBottom);
    if (top == self.topEdge && bottom == self.bottomEdge) return;
    self.topEdge = top; self.bottomEdge = bottom;
    self.edgeColorsChanged(berrry_rgba_color(top), berrry_rgba_color(bottom));
}
- (void)pinched:(UIPinchGestureRecognizer *)g {
    if (!self.ready) return;
    UIGestureRecognizerState st = g.state;
    int phase = st == UIGestureRecognizerStateBegan ? 0 : st == UIGestureRecognizerStateChanged ? 1 :
                st == UIGestureRecognizerStateEnded ? 2 : st == UIGestureRecognizerStateCancelled ||
                st == UIGestureRecognizerStateFailed ? 3 : -1;
    if (phase < 0) return;
    CGPoint p = [g locationInView:self];
    berrry_pinch(phase, g.scale, p.x*self.pixelWidth/self.bounds.size.width, p.y*self.pixelHeight/self.bounds.size.height);
}
// While a widget reads env.touches() (a game pad), two fingers are two
// fingers, not a pinch.
- (BOOL)gestureRecognizerShouldBegin:(UIGestureRecognizer *)g {
    if ([g isKindOfClass:UIPinchGestureRecognizer.class]) return !berrry_fingers_wanted();
    return YES;
}
// Every finger still down, for env.touches().
- (void)fingers:(UIEvent *)event {
    int ids[10], xs[10], ys[10], n = 0;
    double sx = self.pixelWidth / self.bounds.size.width, sy = self.pixelHeight / self.bounds.size.height;
    for (UITouch *t in event.allTouches) {
        if (n >= 10 || t.view != self) continue;
        if (t.phase == UITouchPhaseEnded || t.phase == UITouchPhaseCancelled) continue;
        CGPoint p = [t locationInView:self];
        ids[n] = (int)((uintptr_t)(__bridge void *)t & 0x7fffffff);
        xs[n] = (int)(p.x * sx); ys[n] = (int)(p.y * sy);
        n++;
    }
    berrry_fingers(ids, xs, ys, n);
}
- (void)touches:(NSSet<UITouch *> *)touches phase:(int)phase {
    if (!self.ready) return;
    // Only the first finger is the touch; a second one belongs to the pinch.
    if (phase == 0) {
        if (self.primaryTouch) return;
        self.primaryTouch = touches.anyObject;
    } else if (![touches containsObject:self.primaryTouch]) {
        return;
    }
    UITouch *primary = self.primaryTouch;
    if (phase >= 2) self.primaryTouch = nil;
    // Resolve the native buffer before a tap can move the runtime's caret,
    // switch a field/tab, navigate, or launch a command with the current prompt.
    if (phase == 0) [self.keyboardInput cancelComposition];
    if (phase == 2 && !self.keyboardInput.isFirstResponder) self.keyboardRequested = NO;
    self.fingerDown = phase == 0 || phase == 1;
    CGPoint point = [primary locationInView:self];
    // A move that only slid layers leaves the raster alone: no full-screen redraw.
    double t0 = trace_on() ? CACurrentMediaTime() : 0;
    g_trace_phase = phase;
    berrry_touch(phase, point.x*self.pixelWidth/self.bounds.size.width, point.y*self.pixelHeight/self.bounds.size.height);
    if (t0) trace_step(0, (CACurrentMediaTime() - t0) * 1000);
}
- (void)touchesBegan:(NSSet *)touches withEvent:(UIEvent *)event { [self fingers:event]; [self touches:touches phase:0]; }
- (void)touchesMoved:(NSSet *)touches withEvent:(UIEvent *)event { [self fingers:event]; [self touches:touches phase:1]; }
- (void)touchesEnded:(NSSet *)touches withEvent:(UIEvent *)event { [self fingers:event]; [self touches:touches phase:2]; }
- (void)touchesCancelled:(NSSet *)touches withEvent:(UIEvent *)event { [self fingers:event]; [self touches:touches phase:3]; }
- (void)pressesBegan:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event {
    NSMutableSet *unhandled = [presses mutableCopy];
    for (UIPress *press in presses) {
        UIKey *key = press.key;
        if (!key) continue;
        NSString *special = [BerrryKeyboardInput specialKeyForCode:key.keyCode characters:key.charactersIgnoringModifiers modifiers:key.modifierFlags];
        NSString *name = special ?: key.charactersIgnoringModifiers;
        NSString *text = special ? @"" : key.characters;
        if (!name.length && !text.length) continue;
        // Every named key goes to the engine (focus, default Back); it answers
        // on its own thread, so UIKit never sees a key the engine took.
        berrry_key(name.UTF8String, text.UTF8String);
        [unhandled removeObject:press];
    }
    if (unhandled.count) [super pressesBegan:unhandled withEvent:event];
}
@end
// berrry-app.json "ipadToBottom" (docs/standalone-apps.md): on iPad the canvas
// runs under the home indicator, to the screen's bottom edge; the app reads
// env.screen.safeInsetBottom.
static BOOL berrry_canvas_to_bottom(void) {
    static BOOL on;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        if (UIDevice.currentDevice.userInterfaceIdiom != UIUserInterfaceIdiomPad) return;
        NSData *data = [NSData dataWithContentsOfFile:[NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"berrry-app.json"]];
        NSDictionary *app = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        on = [app isKindOfClass:NSDictionary.class] && [app[@"ipadToBottom"] isEqual:@YES];
    });
    return on;
}
@interface BerrryController : UIViewController
@property(nonatomic,strong) BerrryView *canvas;
@property(nonatomic,strong) UIView *bottomFill;
@property(nonatomic) UIStatusBarStyle barStyle;
@end
@implementation BerrryController
- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.whiteColor;
    self.barStyle = UIStatusBarStyleDarkContent;
    // The strip below the safe area (home indicator) follows the canvas's
    // bottom edge; the view's own background, under the status bar, its top.
    UIView *bottomFill = [[UIView alloc] initWithFrame:CGRectZero];
    bottomFill.translatesAutoresizingMaskIntoConstraints = NO;
    bottomFill.backgroundColor = UIColor.whiteColor;
    [self.view addSubview:bottomFill];
    self.bottomFill = bottomFill;
    BerrryView *canvas = [[BerrryView alloc] initWithFrame:CGRectZero];
    canvas.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:canvas];
    self.canvas = canvas;
    __weak typeof(self) weak = self;
    canvas.edgeColorsChanged = ^(UIColor *top, UIColor *bottom) {
        weak.view.backgroundColor = top;
        weak.bottomFill.backgroundColor = bottom;
        CGFloat r = 1, g = 1, b = 1;
        [top getRed:&r green:&g blue:&b alpha:NULL];
        // Status bar text must contrast with the canvas, not follow dark mode.
        UIStatusBarStyle style = (.299*r + .587*g + .114*b) < .5 ? UIStatusBarStyleLightContent : UIStatusBarStyleDarkContent;
        if (style != weak.barStyle) { weak.barStyle = style; [weak setNeedsStatusBarAppearanceUpdate]; }
    };
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [bottomFill.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [bottomFill.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [bottomFill.topAnchor constraintEqualToAnchor:safe.bottomAnchor],
        [bottomFill.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
        [canvas.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],
        [canvas.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
        [canvas.topAnchor constraintEqualToAnchor:safe.topAnchor],
        [canvas.bottomAnchor constraintEqualToAnchor:berrry_canvas_to_bottom() ? self.view.bottomAnchor : safe.bottomAnchor]]];
}
- (UIStatusBarStyle)preferredStatusBarStyle { return self.barStyle; }
// iPad: no status bar, its strip goes to the canvas (pinned to the safe
// area, which no longer reserves it). The iPhone keeps clock and battery.
- (BOOL)prefersStatusBarHidden { return UIDevice.currentDevice.userInterfaceIdiom == UIUserInterfaceIdiomPad; }
- (BOOL)prefersHomeIndicatorAutoHidden { return berrry_canvas_to_bottom(); }
// iPad keyboards (Magic Keyboard, Smart Keyboard Folio) have no Escape key.
// Command-[ is the iPadOS Back shortcut; it sends Escape, which blurs a
// focused field or closes a sub-view before it pops the screen.
- (NSArray<UIKeyCommand *> *)keyCommands {
    UIKeyCommand *back = [UIKeyCommand commandWithTitle:@"Back" image:nil action:@selector(berrryBack:)
        input:@"[" modifierFlags:UIKeyModifierCommand propertyList:nil];
    return @[back];
}
- (void)berrryBack:(UIKeyCommand *)command {
    if (!self.canvas.ready) return;
    berrry_key("Escape", "");
}
@end
// BERRRY_MAIN_WATCHDOG=1: a background thread pings the main queue every
// 20ms and logs the worst wait each 5s ("berrry main watchdog", also appended
// to Documents/watchdog.log), to show that JS, WASM and terminal work never
// hold main (docs/threading.md). A wait past 50ms also samples main's stack
// ("berrry main stall"), so a stall names what main was doing.
#if defined(__arm64__)
/* Suspend one thread, walk its frame-pointer chain, resume. */
static int thread_stack(thread_t port, uintptr_t *pcs, int max) {
    int n = 0;
    if (thread_suspend(port) != KERN_SUCCESS) return 0;
    arm_thread_state64_t st;
    mach_msg_type_number_t count = ARM_THREAD_STATE64_COUNT;
    if (thread_get_state(port, ARM_THREAD_STATE64, (thread_state_t)&st, &count) == KERN_SUCCESS) {
        pcs[n++] = (uintptr_t)arm_thread_state64_get_pc(st);
        pcs[n++] = (uintptr_t)arm_thread_state64_get_lr(st);
        // Frame records are {fp, lr}; the thread is suspended, so the chain holds still.
        uintptr_t *fp = (uintptr_t *)arm_thread_state64_get_fp(st);
        while (fp && ((uintptr_t)fp & 7) == 0 && n < max) {
            vm_size_t got = 0;
            uintptr_t rec[2];
            if (vm_read_overwrite(mach_task_self(), (vm_address_t)fp, sizeof(rec), (vm_address_t)rec, &got) != KERN_SUCCESS)
                break;
            if (!rec[1]) break;
            pcs[n++] = rec[1];
            if (rec[0] <= (uintptr_t)fp) break;
            fp = (uintptr_t *)rec[0];
        }
    }
    thread_resume(port);
    return n;
}
// Symbolize after resuming: dladdr takes locks the thread may hold.
static void append_stack(NSMutableString *line, const uintptr_t *pcs, int n) {
    for (int i = 0; i < n; i++) {
        Dl_info info;
        uintptr_t pc = pcs[i] & 0x0000000FFFFFFFFFull;   // strip pointer auth
        if (dladdr((void *)pc, &info) && info.dli_sname) [line appendFormat:@" %s", info.dli_sname];
        else [line appendFormat:@" 0x%lx", (unsigned long)pc];
    }
}
/* The JS thread's port, found by name: main can wait on it (a lock it holds). */
static thread_t js_thread_port(void) {
    static thread_t port;
    if (port) return port;
    thread_act_array_t threads;
    mach_msg_type_number_t count = 0;
    if (task_threads(mach_task_self(), &threads, &count) != KERN_SUCCESS) return 0;
    for (mach_msg_type_number_t i = 0; i < count; i++) {
        char name[64] = "";
        pthread_t pt = pthread_from_mach_thread_np(threads[i]);
        if (!port && pt && pthread_getname_np(pt, name, sizeof(name)) == 0 && !strcmp(name, "berrry.js"))
            port = threads[i];
        else mach_port_deallocate(mach_task_self(), threads[i]);
    }
    vm_deallocate(mach_task_self(), (vm_address_t)threads, count * sizeof(thread_t));
    return port;
}
static void main_stall_sample(thread_t main_port, double waited, FILE *out) {
    uintptr_t pcs[32], js[32];
    int n = thread_stack(main_port, pcs, 32);
    thread_t js_port = js_thread_port();
    int jn = js_port ? thread_stack(js_port, js, 32) : 0;
    NSMutableString *line = [NSMutableString stringWithFormat:@"berrry main stall %.0f ms:", waited * 1000];
    append_stack(line, pcs, n);
    if (jn) { [line appendString:@" | js:"]; append_stack(line, js, jn); }
    NSLog(@"%@", line);
    if (out) { fprintf(out, "%s\n", line.UTF8String); fflush(out); }
}
#endif
static void main_watchdog_start(void) {
    int on = getenv("BERRRY_MAIN_WATCHDOG") != NULL;
#if DEBUG
    on = on || getenv("BERRRY_TEST_RUN") != NULL;   // every UI test measures main
#endif
    if (!on) return;
    NSString *path = [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/watchdog.log"];
    FILE *out = fopen(path.fileSystemRepresentation, "a");
    thread_t main_port = pthread_mach_thread_np(pthread_self());   // called on main
    (void)main_port;
    NSThread *thread = [[NSThread alloc] initWithBlock:^{
        double worst = 0, since = CACurrentMediaTime();
        int pings = 0;
        for (;;) @autoreleasepool {
            dispatch_semaphore_t seen = dispatch_semaphore_create(0);
            double t0 = CACurrentMediaTime();
            dispatch_async(dispatch_get_main_queue(), ^{ dispatch_semaphore_signal(seen); });
            if (dispatch_semaphore_wait(seen, dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC)) != 0) {
#if defined(__arm64__)
                main_stall_sample(main_port, CACurrentMediaTime() - t0, out);
#endif
                dispatch_semaphore_wait(seen, DISPATCH_TIME_FOREVER);
            }
            double t1 = CACurrentMediaTime();
            if (t1 - t0 > worst) worst = t1 - t0;
            pings++;
            if (t1 - since >= 5) {
                NSLog(@"berrry main watchdog: %d pings, worst %.1f ms", pings, worst * 1000);
                if (out) {
                    fprintf(out, "%.0f %d pings, worst %.1f ms\n", NSDate.date.timeIntervalSince1970, pings, worst * 1000);
                    fflush(out);
                }
                worst = 0; pings = 0; since = t1;
            }
            [NSThread sleepForTimeInterval:0.02];
        }
    }];
    thread.name = @"berrry.watchdog";
    [thread start];
}
@interface BerrryDelegate : UIResponder <UIApplicationDelegate>
@property(nonatomic,strong) UIWindow *window;
@end
/* Background keepalive (docs/background-jobs.md): while service.jobs has a
 * job running and the app is in the background, hold a background task
 * (store-safe, ~30 s) and, in the DIY build, play silence so iOS keeps the
 * process (and the JS thread's ticks) running until the job ends. The App
 * Store build (BERRRY_STORE) has no audio trick: its agents pause after the
 * background task runs out. */
static int keep_wanted, keep_background, keep_native;
static UIBackgroundTaskIdentifier keep_task;
static int keep_task_held;
#ifndef BERRRY_STORE
static AVAudioEngine *keep_audio;
static void keep_audio_set(int on) {
    if (on == (keep_audio != nil)) return;
    if (!on) { [keep_audio stop]; keep_audio = nil; return; }
    AVAudioSession *session = AVAudioSession.sharedInstance;
    NSError *error = nil;
    // Mixes with whatever else plays, and never takes the route from it.
    if (![session setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeDefault
                      options:AVAudioSessionCategoryOptionMixWithOthers error:&error] ||
        ![session setActive:YES error:&error]) {
        NSLog(@"berrry: keepalive audio session: %@", error); return;
    }
    AVAudioEngine *engine = [AVAudioEngine new];
    AVAudioPlayerNode *node = [AVAudioPlayerNode new];
    AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:44100 channels:1];
    AVAudioPCMBuffer *silence = [[AVAudioPCMBuffer alloc] initWithPCMFormat:format frameCapacity:44100];
    silence.frameLength = 44100;   // zeroed: one second of silence, looped
    [engine attachNode:node];
    [engine connect:node to:engine.mainMixerNode format:format];
    if (![engine startAndReturnError:&error]) { NSLog(@"berrry: keepalive audio: %@", error); return; }
    [node scheduleBuffer:silence atTime:nil options:AVAudioPlayerNodeBufferLoops completionHandler:nil];
    [node play];
    keep_audio = engine;
}
#endif
static void keepalive_apply(void) {
    int on = (keep_wanted || keep_native > 0) && keep_background;
    UIApplication *app = UIApplication.sharedApplication;
    if (on && !keep_task_held) {
        keep_task_held = 1;
        keep_task = [app beginBackgroundTaskWithName:@"berrry.jobs" expirationHandler:^{
            if (keep_task_held) { keep_task_held = 0; [app endBackgroundTask:keep_task]; }
        }];
    } else if (!on && keep_task_held) {
        keep_task_held = 0; [app endBackgroundTask:keep_task];
    }
#ifndef BERRRY_STORE
    keep_audio_set(on);
#endif
    if (on) NSLog(@"berrry: keepalive on (background job running)");
}
void berrry_keepalive_changed(int keep) { keep_wanted = keep; keepalive_apply(); }
void berrry_keepalive_native(int delta) {
    dispatch_async(dispatch_get_main_queue(), ^{ keep_native += delta; keepalive_apply(); });
}

@implementation BerrryDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
    self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
    self.window.rootViewController = [BerrryController new];
    [self.window makeKeyAndVisible];
    main_watchdog_start();
    // Picked folders: resolve the bookmarks and start access for the whole
    // process (widgets, terminal and agents use them in place).
    [[BerrryFolders shared] restore];
    collect_shared();
    // git (lg2) refuses to stash or commit without an identity: a fresh
    // install gets "Berrry OS (<device>)" <device@berrry.app> in the global
    // config, which lg2 reads from $HOME/Documents/.gitconfig. iOS 16+ names
    // every device by its model ("iPad"). Never replaces one already set.
#if BERRRY_TERMINAL
    NSString *gitconfig = [BerrryUserHome() stringByAppendingPathComponent:@"Documents/.gitconfig"];
    berrry_ensure_git_identity(gitconfig.fileSystemRepresentation, UIDevice.currentDevice.name.UTF8String);
#endif
    return YES;
}
// A Spotlight result (SpotlightSessions.h): resume that agent session.
- (BOOL)application:(UIApplication *)application continueUserActivity:(NSUserActivity *)activity
 restorationHandler:(void (^)(NSArray<id<UIUserActivityRestoring>> *))restorationHandler {
    NSString *link = BerrrySpotlightLinkForActivity(activity);
    return link ? berrry_open_link(link.UTF8String) != 0 : NO;
}
- (BOOL)application:(UIApplication *)application openURL:(NSURL *)url options:(NSDictionary *)options {
    // Open in Berrry (CFBundleDocumentTypes): the file goes into the inbox
    // and the chooser opens (OpenIn.h, app.openin@full).
    if (url.isFileURL) {
        BOOL inPlace = [options[UIApplicationOpenURLOptionsOpenInPlaceKey] boolValue];
        if (![BerrryInbox importURL:url inPlace:inPlace]) return NO;
        return berrry_open_link("berrry://app.openin@full") != 0;
    }
    return berrry_open_link(url.absoluteString.UTF8String) != 0;
}
// Share-extension hand-offs waiting in the app group: move them in and show
// the chooser (the extension's own berrry:// open is DIY-only).
static void collect_shared(void) {
    if ([BerrryInbox collect] > 0) berrry_open_link("berrry://app.openin@full");
}
- (void)applicationWillEnterForeground:(UIApplication *)application {
    berrry_set_foreground(1);
    keep_background = 0; keepalive_apply();
    collect_shared();
}
- (void)applicationDidEnterBackground:(UIApplication *)application {
    berrry_set_foreground(0);
    // Leaving the app is when the Home Screen widget shows: redraw it.
    BerrryWidgetSurfaceRefresh(@"background");
    BerrrySpotlightIndexSessions();
    keep_background = 1; keepalive_apply();
    // The save runs on the JS thread; keep the process alive until it lands.
    __block UIBackgroundTaskIdentifier task = [application beginBackgroundTaskWithExpirationHandler:^{
        [application endBackgroundTask:task]; task = UIBackgroundTaskInvalid;
    }];
    berrry_save(^{
        if (task != UIBackgroundTaskInvalid) { [application endBackgroundTask:task]; task = UIBackgroundTaskInvalid; }
    });
}
// The one place main waits for JS, bounded (docs/threading.md).
// Never wait for JS on main: queue the save. Backgrounding already saved,
// and env.state writes itself within ~2s of any change.
- (void)applicationWillTerminate:(UIApplication *)application { berrry_save(^{}); }
@end
int main(int argc, char **argv) {
    BerrryVirtualPathsInit(); // before any thread can run a command
    @autoreleasepool { return UIApplicationMain(argc, argv, nil, NSStringFromClass(BerrryDelegate.class)); }
}
