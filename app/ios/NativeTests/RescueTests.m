#import <XCTest/XCTest.h>
#import <UIKit/UIKit.h>
#import "../Runtime.h"

// The built-in rescue screen in the running app (docs/security-modes.md,
// "iOS"): berrry://rescue opens it, "Start Berrry OS" goes back to the code
// tree. The guard's counting policy is covered on the Mac
// (tools/ios/test-rescue-host.sh); XCTest launches never count as starts.
@interface RescueTests : XCTestCase
@end

@implementation RescueTests
- (BOOL)open:(NSString *)url {
    id<UIApplicationDelegate> delegate = UIApplication.sharedApplication.delegate;
    return [delegate application:UIApplication.sharedApplication openURL:[NSURL URLWithString:url] options:@{}];
}
- (BOOL)waitFor:(BOOL (^)(void))condition seconds:(double)seconds {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    while (!condition() && deadline.timeIntervalSinceNow > 0)
        [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
    return condition();
}
- (BOOL)isRescue { return !strcmp(berrry_route(), "app.rescue@full"); }
- (BOOL)tapZone:(const char *)wanted {
    for (int i = 0; i < berrry_zone_count(); i++) {
        int x, y, w, h;
        if (strcmp(berrry_zone(i, &x, &y, &w, &h), wanted)) continue;
        berrry_touch(0, x + w / 2, y + h / 2);
        berrry_touch(2, x + w / 2, y + h / 2);
        return YES;
    }
    return NO;
}
- (BOOL)hasZone:(const char *)wanted {
    for (int i = 0; i < berrry_zone_count(); i++) {
        int x, y, w, h;
        if (!strcmp(berrry_zone(i, &x, &y, &w, &h), wanted)) return YES;
    }
    return NO;
}

- (void)testRescueLinkOpensRescueAndStartReturns {
    XCTAssertTrue([self open:@"BERRRY://rescue/"]);
    XCTAssertTrue([self waitFor:^BOOL { return [self isRescue]; } seconds:10], @"%s", berrry_route());
    XCTAssertTrue([self waitFor:^BOOL { return [self hasZone:"r:restart"]; } seconds:5]);
    // Rows that need a second tap, and no mode switch on iOS.
    XCTAssertTrue([self hasZone:"r:term"]);
    XCTAssertTrue([self hasZone:"r:logs"]);
    XCTAssertFalse([self hasZone:"r:mode"]);
    // A link to an app is ignored while rescue is up.
    [self open:@"berrry://app.todo@full"];
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.5]];
    XCTAssertTrue([self isRescue], @"%s", berrry_route());

    XCTAssertTrue([self tapZone:"r:restart"]);
    XCTAssertTrue([self waitFor:^BOOL { return berrry_route()[0] && ![self isRescue]; } seconds:15],
                  @"%s", berrry_route());
    XCTAssertTrue(!strncmp(berrry_route(), "app.", 4), @"%s", berrry_route());
}

- (void)testSaveLogsWritesToDocumentsLogs {
    NSString *logs = [NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject
                      stringByAppendingPathComponent:@"logs"];
    NSArray *before = [NSFileManager.defaultManager contentsOfDirectoryAtPath:logs error:nil] ?: @[];
    XCTAssertTrue([self open:@"berrry://rescue"]);
    XCTAssertTrue([self waitFor:^BOOL { return [self hasZone:"r:logs"]; } seconds:10], @"%s", berrry_route());
    XCTAssertTrue([self tapZone:"r:logs"]);
    XCTAssertTrue([self waitFor:^BOOL {
        NSArray *now = [NSFileManager.defaultManager contentsOfDirectoryAtPath:logs error:nil] ?: @[];
        return now.count > before.count;
    } seconds:15]);
    NSArray *now = [[NSFileManager.defaultManager contentsOfDirectoryAtPath:logs error:nil]
                    sortedArrayUsingSelector:@selector(compare:)];
    NSString *report = [NSString stringWithContentsOfFile:[logs stringByAppendingPathComponent:now.lastObject]
                                                 encoding:NSUTF8StringEncoding error:nil];
    XCTAssertTrue([report containsString:@"Berrry OS rescue report (iOS)"], @"%@", report);
    XCTAssertTrue([report containsString:@"process log"], @"%@", report);
    XCTAssertTrue([self tapZone:"r:restart"]);
    XCTAssertTrue([self waitFor:^BOOL { return berrry_route()[0] && ![self isRescue]; } seconds:15],
                  @"%s", berrry_route());
}
@end
