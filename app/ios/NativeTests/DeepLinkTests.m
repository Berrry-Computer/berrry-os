#import <XCTest/XCTest.h>
#import <UIKit/UIKit.h>
#import "../Runtime.h"
#include "../../jni/deeplink.h"

@interface DeepLinkTests : XCTestCase
@end

@implementation DeepLinkTests
- (BOOL)open:(NSString *)url {
    id<UIApplicationDelegate> delegate = UIApplication.sharedApplication.delegate;
    return [delegate application:UIApplication.sharedApplication openURL:[NSURL URLWithString:url] options:@{}];
}
- (BOOL)waitForRoute:(const char *)route {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
    while (strcmp(berrry_route(), route) && deadline.timeIntervalSinceNow > 0)
        [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
    return !strcmp(berrry_route(), route);
}
- (void)testParserAcceptsOnlyAppSpecs {
    char spec[128];
    XCTAssertTrue(berrry_deeplink_spec("berrry://app.todo@full", spec, sizeof(spec)));
    XCTAssertEqual(strcmp(spec, "app.todo@full()"), 0);
    XCTAssertTrue(berrry_deeplink_spec("BERRRY://app.food@full/?slug=x#y", spec, sizeof(spec)));
    XCTAssertEqual(strcmp(spec, "app.food@full()"), 0);
    XCTAssertTrue(berrry_deeplink_spec("berrry://app.home.launcher@full+scroll(columns~int)", spec, sizeof(spec)));
    for (NSString *bad in @[@"berrry://dev.testbed_runner@full", @"berrry://service.x@full", @"berrry://app.todo",
                            @"berrry://app.a@b@c", @"berrry://app.t%40full", @"berrry://app.t@full(../x)",
                            @"berrry://app.T@full", @"vibe://app.todo@full", @"https://app.todo@full"])
        XCTAssertFalse(berrry_deeplink_spec(bad.UTF8String, spec, sizeof(spec)), @"%@", bad);
}
- (void)testDelegateOpensAppLinksAndIgnoresOthers {
    XCTAssertTrue([self open:@"berrry://app.converter@full"]);
    XCTAssertTrue([self waitForRoute:"app.converter@full()"], @"%s", berrry_route());
    XCTAssertFalse([self open:@"berrry://dev.testbed_runner@full"]);
    XCTAssertFalse([self open:@"https://example.com"]);
    // A well-formed link to an app this build lacks keeps the current screen.
    [self open:@"berrry://app.nonexistent@full"];
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.5]];
    XCTAssertEqual(strcmp(berrry_route(), "app.converter@full()"), 0, @"%s", berrry_route());
    XCTAssertTrue([self open:@"berrry://app.home.launcher@full+scroll(columns~int)"]);
    XCTAssertTrue([self waitForRoute:"app.home.launcher@full+scroll(columns~int)"], @"%s", berrry_route());
}
@end
