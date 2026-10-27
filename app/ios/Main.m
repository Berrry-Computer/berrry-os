#import <UIKit/UIKit.h>
#import "Runtime.h"
#import "NativeServices.h"
#import "CommandJS.h"
#import "CommandWasi.h"
#import "CommandRipgrep.h"
#import "MapTestFixture.h"
#import "KeyboardInput.h"
#import "LayerPresenter.h"

@interface BerrryView : UIView
@property(nonatomic,strong) BerrryNativeServices *nativeServices;
@property(nonatomic,strong) BerrryKeyboardInput *keyboardInput;
@property(nonatomic) BOOL keyboardRequested;
@property(nonatomic,copy) NSString *keyboardMode;
@property(nonatomic,copy) NSString *keyboardContext;
@property(nonatomic) int pixelWidth;
@property(nonatomic) int pixelHeight;
@property(nonatomic) BOOL ready;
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
@implementation BerrryView
- (instancetype)initWithFrame:(CGRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.backgroundColor = UIColor.whiteColor;
        self.multipleTouchEnabled = NO;
        self.contentMode = UIViewContentModeRedraw;
        self.accessibilityLabel = @"Berrry OS";
        self.keyboardInput = [[BerrryKeyboardInput alloc] initWithFrame:CGRectMake(0, 0, 1, 1)];
        __weak typeof(self) weak = self;
        self.keyboardInput.keyHandler = ^(NSString *key, NSString *text) {
            if (!weak.ready) return;
            berrry_key(key.UTF8String, text.UTF8String);
            [weak setNeedsDisplay];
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
        CGFloat oldScale = self.contentScaleFactor;
        self.contentScaleFactor = scale;
        if (berrry_resize(width, height, scale) != 0) { self.contentScaleFactor = oldScale; return; }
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
    BerrryRegisterJSCommand();
    BerrryRegisterWasiCommands();
    BerrryRegisterRipgrepCommand();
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
    self.ready = berrry_start(NSBundle.mainBundle.resourcePath.UTF8String,
        documents.UTF8String, self.pixelWidth, self.pixelHeight, scale) == 0;
    if (!self.ready) {
        UILabel *label = [[UILabel alloc] initWithFrame:self.bounds];
        label.text = @"Berrry could not start. Check the device log.";
        label.numberOfLines = 0; label.textAlignment = NSTextAlignmentCenter;
        label.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        [self addSubview:label];
        self.startErrorLabel = label;
        return;
    }
    [self becomeFirstResponder];
    // env.layers draws through Core Animation: one CALayer per layer above the raster.
    self.layerPresenter = [[BerrryLayerPresenter alloc] initWithView:self];
    self.layerPresenter.pixelsPerPoint = scale;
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
#endif
    self.displayLink = [CADisplayLink displayLinkWithTarget:self selector:@selector(tick:)];
    self.displayLink.preferredFramesPerSecond = 30;
    [self.displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    [self setNeedsDisplay];
}
- (void)tick:(CADisplayLink *)link {
    if (berrry_tick()) [self setNeedsDisplay];
    // Layer animations step on this link: full rate while they run, 30 at rest.
    NSInteger fps = berrry_layers_animating() ? 60 : 30;
    if (link.preferredFramesPerSecond != fps) link.preferredFramesPerSecond = fps;
    [self syncKeyboard];
}
- (void)drawRect:(CGRect)rect {
    if (!self.ready) return;
    // The raster is RGBA32 with bytes R,G,B,A (alpha unused), rows packed.
    CGColorSpaceRef colors = CGColorSpaceCreateDeviceRGB();
    CGDataProviderRef provider = CGDataProviderCreateWithData(NULL, berrry_pixels(),
        (size_t)self.pixelWidth*self.pixelHeight*4, NULL);
    CGImageRef image = CGImageCreate(self.pixelWidth, self.pixelHeight, 8, 32, (size_t)self.pixelWidth*4,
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
    [self reportEdgeColors];
}
static UIColor *berrry_rgba_color(uint32_t p) {
    const unsigned char *b = (const unsigned char *)&p;
    return [UIColor colorWithRed:b[0]/255.0 green:b[1]/255.0 blue:b[2]/255.0 alpha:1];
}
- (void)reportEdgeColors {
    if (!self.edgeColorsChanged || self.pixelWidth < 1 || self.pixelHeight < 1) return;
    const uint32_t *pixels = (const uint32_t *)berrry_pixels();
    // Leftmost column: headers and footers draw inside PAD, the edge is background.
    uint32_t top = pixels[0] | 0xFF000000u, bottom = pixels[(size_t)(self.pixelHeight-1)*self.pixelWidth] | 0xFF000000u;
    if (top == self.topEdge && bottom == self.bottomEdge) return;
    self.topEdge = top; self.bottomEdge = bottom;
    self.edgeColorsChanged(berrry_rgba_color(top), berrry_rgba_color(bottom));
}
- (void)touches:(NSSet<UITouch *> *)touches phase:(int)phase {
    if (!self.ready) return;
    // Resolve the native buffer before a tap can move the runtime's caret,
    // switch a field/tab, navigate, or launch a command with the current prompt.
    if (phase == 0) [self.keyboardInput cancelComposition];
    if (phase == 2 && !self.keyboardInput.isFirstResponder) self.keyboardRequested = NO;
    CGPoint point = [touches.anyObject locationInView:self];
    berrry_touch(phase, point.x*self.pixelWidth/self.bounds.size.width, point.y*self.pixelHeight/self.bounds.size.height);
    [self setNeedsDisplay];
}
- (void)touchesBegan:(NSSet *)touches withEvent:(UIEvent *)event { [self touches:touches phase:0]; }
- (void)touchesMoved:(NSSet *)touches withEvent:(UIEvent *)event { [self touches:touches phase:1]; }
- (void)touchesEnded:(NSSet *)touches withEvent:(UIEvent *)event { [self touches:touches phase:2]; }
- (void)touchesCancelled:(NSSet *)touches withEvent:(UIEvent *)event { [self touches:touches phase:3]; }
- (void)pressesBegan:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event {
    NSMutableSet *unhandled = [presses mutableCopy];
    for (UIPress *press in presses) {
        UIKey *key = press.key;
        if (!key) continue;
        NSString *special = [BerrryKeyboardInput specialKeyForCode:key.keyCode characters:key.charactersIgnoringModifiers modifiers:key.modifierFlags];
        NSString *name = special ?: key.charactersIgnoringModifiers;
        NSString *text = special ? @"" : key.characters;
        if (!name.length && !text.length) continue;
        if (berrry_key(name.UTF8String, text.UTF8String)) [unhandled removeObject:press];
    }
    if (unhandled.count != presses.count) [self setNeedsDisplay];
    if (unhandled.count) [super pressesBegan:unhandled withEvent:event];
}
@end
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
        [canvas.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor]]];
}
- (UIStatusBarStyle)preferredStatusBarStyle { return self.barStyle; }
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
    [self.canvas setNeedsDisplay];
}
@end
@interface BerrryDelegate : UIResponder <UIApplicationDelegate>
@property(nonatomic,strong) UIWindow *window;
@end
@implementation BerrryDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
    self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
    self.window.rootViewController = [BerrryController new];
    [self.window makeKeyAndVisible];
    return YES;
}
- (BOOL)application:(UIApplication *)application openURL:(NSURL *)url options:(NSDictionary *)options {
    return berrry_open_link(url.absoluteString.UTF8String) != 0;
}
- (void)applicationDidEnterBackground:(UIApplication *)application { berrry_save(); }
- (void)applicationWillTerminate:(UIApplication *)application { berrry_save(); }
@end
int main(int argc, char **argv) {
    @autoreleasepool { return UIApplicationMain(argc, argv, nil, NSStringFromClass(BerrryDelegate.class)); }
}
