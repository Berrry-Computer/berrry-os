#import <XCTest/XCTest.h>
#import <UIKit/UIKit.h>
#import "../Runtime.h"
#include "../../android/jni/deeplink.h"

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
- (void)testParamsAreOptInPerApp {
    char params[256];
    // Only the names the app lists in its link-params file survive.
    XCTAssertEqual(berrry_deeplink_params("berrry://app.wine@full?exe=SOL.EXE&spec=dev.x", "exe",
                                          params, sizeof(params)), 1);
    XCTAssertEqual(strcmp(params, "{\"exe\":\"SOL.EXE\"}"), 0, @"%s", params);
    XCTAssertEqual(berrry_deeplink_params("berrry://app.wine@full?exe=a%20b%22+c#frag", "x, exe",
                                          params, sizeof(params)), 1);
    XCTAssertEqual(strcmp(params, "{\"exe\":\"a b\\\" c\"}"), 0, @"%s", params);
    // No list, a name not on it, an underscore name, control bytes: nothing.
    for (NSString *bad in @[@"berrry://app.wine@full?exe=x", @"berrry://app.wine@full?_tab=1",
                            @"berrry://app.wine@full?exe=%0a", @"berrry://app.wine@full?exe",
                            @"berrry://app.wine@full"]) {
        const char *allowed = [bad hasSuffix:@"?exe=x"] ? "" : "exe _tab";
        XCTAssertEqual(berrry_deeplink_params(bad.UTF8String, allowed, params, sizeof(params)), 0, @"%@", bad);
        XCTAssertEqual(strcmp(params, "{}"), 0, @"%@ -> %s", bad, params);
    }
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
    // A query the app did not opt into is dropped; the link still opens it.
    XCTAssertTrue([self open:@"berrry://app.todo@full?x=1"]);
    XCTAssertTrue([self waitForRoute:"app.todo@full()"], @"%s", berrry_route());
    XCTAssertTrue([self open:@"berrry://app.home.launcher@full+scroll(columns~int)"]);
    XCTAssertTrue([self waitForRoute:"app.home.launcher@full+scroll(columns~int)"], @"%s", berrry_route());
}
@end
