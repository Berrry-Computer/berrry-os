#import <XCTest/XCTest.h>
#import "../LightController.h"

@interface LightScreenFixture : UIScreen
@property(nonatomic) CGFloat testBrightness;
@end
@implementation LightScreenFixture
- (CGFloat)brightness { return self.testBrightness; }
- (void)setBrightness:(CGFloat)value { self.testBrightness = value; }
@end
@interface LightControllerTests : XCTestCase
@end
@implementation LightControllerTests
- (void)testBrightnessRestoresOriginalAcrossChangesAndBackground {
    LightScreenFixture *screen = [LightScreenFixture new];
    screen.brightness = 0.45;
    BerrryLightController *light = [[BerrryLightController alloc] initWithScreen:screen];
    __block BOOL active = YES; // a device test host may be inactive (screen off)
    light.applicationActive = ^BOOL { return active; };
    XCTAssertTrue([light setBrightness:1]);
    XCTAssertEqualWithAccuracy(screen.brightness, 1, 0.001);
    XCTAssertTrue([light setBrightness:0.8]);
    XCTAssertFalse([light setBrightness:NAN]);
    XCTAssertFalse([light setBrightness:1.1]);
    [light setBrightness:-1];
    XCTAssertEqualWithAccuracy(screen.brightness, 0.45, 0.001);
    screen.brightness = 0.6;
    [light setBrightness:1];
    [NSNotificationCenter.defaultCenter postNotificationName:UIApplicationDidEnterBackgroundNotification object:nil];
    XCTAssertEqualWithAccuracy(screen.brightness, 0.6, 0.001);
    [light reset];
    XCTAssertEqualWithAccuracy(screen.brightness, 0.6, 0.001);
    active = NO; // never touch brightness from the background
    XCTAssertFalse([light setBrightness:1]);
    XCTAssertEqualWithAccuracy(screen.brightness, 0.6, 0.001);
}
@end
