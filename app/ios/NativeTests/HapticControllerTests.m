#import <XCTest/XCTest.h>
#import <UIKit/UIKit.h>
#import "../HapticController.h"

@interface HapticPlayerFixture : NSObject
@property(nonatomic) NSUInteger stops;
@end
@implementation HapticPlayerFixture
- (BOOL)stopAtTime:(NSTimeInterval)time error:(NSError **)error { self.stops++; return YES; }
@end
@interface HapticEngineFixture : NSObject
@property(nonatomic,copy) void (^stoppedHandler)(CHHapticEngineStoppedReason);
@property(nonatomic,copy) void (^resetHandler)(void);
@property(nonatomic) NSUInteger stops;
@end
@implementation HapticEngineFixture
- (void)stopWithCompletionHandler:(void (^)(NSError *))handler { self.stops++; if (handler) handler(nil); }
@end
@interface HapticControllerTests : XCTestCase
@end
@implementation HapticControllerTests
- (void)testPatternPreservesWaitsAndPulseDurations {
    NSError *error = nil;
    CHHapticPattern *pattern = [BerrryHapticController patternForTimings:@[@100,@200,@300,@400] error:&error];
    XCTAssertNotNil(pattern); XCTAssertNil(error);
    XCTAssertEqualWithAccuracy(pattern.duration, 1, 0.0001);
    NSDictionary *exported = [pattern exportDictionaryAndReturnError:&error];
    NSArray *events = exported[@"Pattern"];
    XCTAssertEqual(events.count, 2u);
    XCTAssertEqualWithAccuracy([events[0][@"Event"][@"Time"] doubleValue], .1, .0001);
    XCTAssertEqualWithAccuracy([events[0][@"Event"][@"EventDuration"] doubleValue], .2, .0001);
    XCTAssertEqualWithAccuracy([events[1][@"Event"][@"Time"] doubleValue], .6, .0001);
    XCTAssertEqualWithAccuracy([events[1][@"Event"][@"EventDuration"] doubleValue], .4, .0001);
}
- (void)testMalformedAndUnboundedPatternsAreRejected {
    for (id timings in @[@[], @[@0], @[@0,@0], @[@0,@(-1)], @[@0,@(NAN)], @[@0,@(INFINITY)], @[@0,@10001], @[@0,@"50"], @"invalid"]) {
        NSError *error = nil;
        XCTAssertNil([BerrryHapticController patternForTimings:timings error:&error]);
        XCTAssertEqualObjects(error.domain, @"BerrryHaptics");
    }
    NSMutableArray *tooMany = [NSMutableArray new];
    for (int i=0;i<66;i++) [tooMany addObject:@1];
    XCTAssertNil([BerrryHapticController patternForTimings:tooMany error:nil]);
    XCTAssertNotNil(([BerrryHapticController patternForTimings:@[@0,@10000] error:nil]));
}
- (void)testStopAndBackgroundReleasePlayback {
    BerrryHapticController *controller = [BerrryHapticController new];
    for (NSNumber *background in @[@NO,@YES]) {
        HapticEngineFixture *engine = [HapticEngineFixture new];
        HapticPlayerFixture *player = [HapticPlayerFixture new];
        engine.stoppedHandler = ^(CHHapticEngineStoppedReason reason) {};
        engine.resetHandler = ^{};
        [controller setValue:engine forKey:@"engine"];
        [controller setValue:player forKey:@"player"];
        if (background.boolValue) [NSNotificationCenter.defaultCenter postNotificationName:UIApplicationDidEnterBackgroundNotification object:nil];
        else [controller stop];
        XCTAssertEqual(player.stops, 1u); XCTAssertEqual(engine.stops, 1u);
        XCTAssertNil(engine.stoppedHandler); XCTAssertNil(engine.resetHandler);
        XCTAssertNil([controller valueForKey:@"player"]); XCTAssertNil([controller valueForKey:@"engine"]);
        [controller stop]; XCTAssertEqual(player.stops, 1u);
    }
}
@end
