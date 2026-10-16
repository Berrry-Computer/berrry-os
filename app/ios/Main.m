#import <UIKit/UIKit.h>
#import "Runtime.h"

@interface BerrryView : UIView
@property(nonatomic) int pixelWidth;
@property(nonatomic) int pixelHeight;
@property(nonatomic) BOOL ready;
@property(nonatomic,strong) CADisplayLink *displayLink;
@property(nonatomic,strong) NSArray *zoneElements;
@property(nonatomic,copy) NSString *zoneSignature;
@end
@implementation BerrryView
- (instancetype)initWithFrame:(CGRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.backgroundColor = UIColor.whiteColor;
        self.multipleTouchEnabled = NO;
        self.contentMode = UIViewContentModeRedraw;
        self.accessibilityLabel = @"Berrry OS";
    }
    return self;
}
- (NSArray *)accessibilityElements {
    NSMutableString *signature = [NSMutableString string];
    for (int i = 0; i < berrry_zone_count(); i++) {
        int x, y, w, h;
        const char *name = berrry_zone(i, &x, &y, &w, &h);
        [signature appendFormat:@"%s:%d,%d,%d,%d;", name, x, y, w, h];
    }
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
    self.zoneElements = elements;
    return elements;
}
- (BOOL)canBecomeFirstResponder { return YES; }
- (void)layoutSubviews {
    [super layoutSubviews];
    if (self.ready || self.bounds.size.width < 1) return;
    CGFloat scale = self.window.screen.scale;
    self.contentScaleFactor = scale;
    self.pixelWidth = (int)lround(self.bounds.size.width * scale);
    self.pixelHeight = (int)lround(self.bounds.size.height * scale);
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
#if DEBUG
    // UI tests keep their own data without resetting the installed app.
    NSString *testRun = NSProcessInfo.processInfo.environment[@"BERRRY_TEST_RUN"];
    if (testRun && [[NSUUID alloc] initWithUUIDString:testRun]) {
        documents = [documents stringByAppendingPathComponent:[@"TestRuns" stringByAppendingPathComponent:testRun]];
    }
#endif
    for (NSString *dir in @[@"data", @"state"]) {
        [[NSFileManager defaultManager] createDirectoryAtPath:[documents stringByAppendingPathComponent:dir]
            withIntermediateDirectories:YES attributes:nil error:nil];
    }
    self.ready = berrry_start(NSBundle.mainBundle.resourcePath.UTF8String,
        documents.UTF8String, self.pixelWidth, self.pixelHeight, scale) == 0;
    if (!self.ready) {
        UILabel *label = [[UILabel alloc] initWithFrame:self.bounds];
        label.text = @"Berrry could not start. Check the device log.";
        label.numberOfLines = 0; label.textAlignment = NSTextAlignmentCenter;
        [self addSubview:label];
        return;
    }
    [self becomeFirstResponder];
    self.displayLink = [CADisplayLink displayLinkWithTarget:self selector:@selector(tick:)];
    self.displayLink.preferredFramesPerSecond = 30;
    [self.displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    [self setNeedsDisplay];
}
- (void)tick:(CADisplayLink *)link {
    if (berrry_tick()) [self setNeedsDisplay];
}
- (void)drawRect:(CGRect)rect {
    if (!self.ready) return;
    CGColorSpaceRef colors = CGColorSpaceCreateDeviceGray();
    CGDataProviderRef provider = CGDataProviderCreateWithData(NULL, berrry_pixels(), self.pixelWidth*self.pixelHeight, NULL);
    CGImageRef image = CGImageCreate(self.pixelWidth, self.pixelHeight, 8, 8, self.pixelWidth,
        colors, (CGBitmapInfo)kCGImageAlphaNone, provider, NULL, false, kCGRenderingIntentDefault);
    CGContextRef ctx = UIGraphicsGetCurrentContext();
    CGContextSaveGState(ctx);
    CGContextTranslateCTM(ctx, 0, self.bounds.size.height);
    CGContextScaleCTM(ctx, 1, -1);
    CGContextSetInterpolationQuality(ctx, kCGInterpolationNone);
    CGContextDrawImage(ctx, self.bounds, image);
    CGContextRestoreGState(ctx);
    CGImageRelease(image); CGDataProviderRelease(provider); CGColorSpaceRelease(colors);
}
- (void)touches:(NSSet<UITouch *> *)touches phase:(int)phase {
    if (!self.ready) return;
    CGPoint point = [touches.anyObject locationInView:self];
    berrry_touch(phase, point.x*self.pixelWidth/self.bounds.size.width, point.y*self.pixelHeight/self.bounds.size.height);
    [self setNeedsDisplay];
}
- (void)touchesBegan:(NSSet *)touches withEvent:(UIEvent *)event { [self touches:touches phase:0]; }
- (void)touchesMoved:(NSSet *)touches withEvent:(UIEvent *)event { [self touches:touches phase:1]; }
- (void)touchesEnded:(NSSet *)touches withEvent:(UIEvent *)event { [self touches:touches phase:2]; }
- (void)touchesCancelled:(NSSet *)touches withEvent:(UIEvent *)event { [self touches:touches phase:3]; }
- (void)pressesBegan:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event {
    BOOL handled = NO;
    for (UIPress *press in presses) {
        UIKey *key = press.key;
        if (!key) continue;
        NSString *name = key.charactersIgnoringModifiers;
        switch (key.keyCode) {
            case UIKeyboardHIDUsageKeyboardEscape: name = @"Escape"; break;
            case UIKeyboardHIDUsageKeyboardReturnOrEnter: name = @"Enter"; break;
            case UIKeyboardHIDUsageKeyboardDeleteOrBackspace: name = @"Backspace"; break;
            case UIKeyboardHIDUsageKeyboardLeftArrow: name = @"ArrowLeft"; break;
            case UIKeyboardHIDUsageKeyboardRightArrow: name = @"ArrowRight"; break;
            case UIKeyboardHIDUsageKeyboardUpArrow: name = @"ArrowUp"; break;
            case UIKeyboardHIDUsageKeyboardDownArrow: name = @"ArrowDown"; break;
            default: break;
        }
        handled |= berrry_key(name.UTF8String, key.characters.UTF8String);
    }
    if (handled) [self setNeedsDisplay]; else [super pressesBegan:presses withEvent:event];
}
@end
@interface BerrryController : UIViewController
@end
@implementation BerrryController
- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.whiteColor;
    BerrryView *canvas = [[BerrryView alloc] initWithFrame:CGRectZero];
    canvas.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:canvas];
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [canvas.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],
        [canvas.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
        [canvas.topAnchor constraintEqualToAnchor:safe.topAnchor],
        [canvas.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor]]];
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
- (void)applicationDidEnterBackground:(UIApplication *)application { berrry_save(); }
- (void)applicationWillTerminate:(UIApplication *)application { berrry_save(); }
@end
int main(int argc, char **argv) {
    @autoreleasepool { return UIApplicationMain(argc, argv, nil, NSStringFromClass(BerrryDelegate.class)); }
}
