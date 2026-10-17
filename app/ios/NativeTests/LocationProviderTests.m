#import <XCTest/XCTest.h>
#import "../LocationProvider.h"
#import <UIKit/UIKit.h>

@interface LocationManagerFixture : CLLocationManager
@property(nonatomic) CLAuthorizationStatus status;
@property(nonatomic,strong) CLLocation *cached;
@property(nonatomic,weak) id<CLLocationManagerDelegate> callback;
@property(nonatomic) int permissionRequests, locationRequests, stops;
@end
@implementation LocationManagerFixture
- (CLAuthorizationStatus)authorizationStatus { return self.status; }
- (CLLocation *)location { return self.cached; }
- (void)setDelegate:(id<CLLocationManagerDelegate>)delegate { self.callback = delegate; }
- (id<CLLocationManagerDelegate>)delegate { return self.callback; }
- (void)requestWhenInUseAuthorization { self.permissionRequests++; }
- (void)requestLocation { self.locationRequests++; }
- (void)stopUpdatingLocation { self.stops++; }
@end

@interface LocationProviderTests : XCTestCase
@end
@implementation LocationProviderTests
- (CLLocation *)fix:(double)latitude age:(NSTimeInterval)age accuracy:(double)accuracy {
    return [[CLLocation alloc] initWithCoordinate:CLLocationCoordinate2DMake(latitude, -122.03)
        altitude:0 horizontalAccuracy:accuracy verticalAccuracy:-1 timestamp:[NSDate dateWithTimeIntervalSinceNow:-age]];
}
- (void)testPermissionThenSharedOneShotAndFreshestFix {
    LocationManagerFixture *manager = [LocationManagerFixture new];
    BerrryLocationProvider *provider = [[BerrryLocationProvider alloc] initWithManager:manager timeout:5];
    XCTAssertNotNil(provider.lastKnown[@"error"]);
    __block int replies = 0;
    BerrryLocationReply reply = ^(NSDictionary *result) {
        replies++;
        XCTAssertNil(result[@"error"]);
        XCTAssertEqualObjects(result[@"data"][@"lat"], @38);
        XCTAssertEqualObjects(result[@"data"][@"provider"], @"corelocation");
        XCTAssertEqualObjects(result[@"data"][@"fresh"], @YES);
        XCTAssertEqualObjects(result[@"data"][@"acc"], @25);
    };
    [provider request:reply]; [provider request:reply];
    XCTAssertEqual(manager.permissionRequests, 1); XCTAssertEqual(manager.locationRequests, 0);
    manager.status = kCLAuthorizationStatusAuthorizedWhenInUse;
    [provider locationManagerDidChangeAuthorization:manager];
    [provider locationManagerDidChangeAuthorization:manager];
    XCTAssertEqual(manager.locationRequests, 1);
    [provider locationManager:manager didUpdateLocations:@[[self fix:38 age:0 accuracy:25], [self fix:37 age:10 accuracy:10]]];
    XCTAssertEqual(replies, 2); XCTAssertEqual(manager.stops, 1);
    [provider locationManager:manager didUpdateLocations:@[[self fix:39 age:0 accuracy:1]]];
    XCTAssertEqual(replies, 2);
    XCTAssertEqualObjects(provider.lastKnown[@"data"][@"lat"], @38);
    manager.status = kCLAuthorizationStatusDenied;
    [provider locationManagerDidChangeAuthorization:manager];
    XCTAssertNotNil(provider.lastKnown[@"error"]);
}
- (void)testDenialStaleInvalidAndErrorDoNotReturnFix {
    LocationManagerFixture *manager = [LocationManagerFixture new];
    BerrryLocationProvider *provider = [[BerrryLocationProvider alloc] initWithManager:manager timeout:5];
    __block int errors = 0;
    BerrryLocationReply reply = ^(NSDictionary *result) { XCTAssertNotNil(result[@"error"]); XCTAssertNil(result[@"data"]); errors++; };
    manager.status = kCLAuthorizationStatusDenied; [provider request:reply];
    XCTAssertEqual(manager.permissionRequests, 0); XCTAssertEqual(manager.locationRequests, 0);
    manager.status = kCLAuthorizationStatusAuthorizedWhenInUse;
    for (CLLocation *bad in @[[self fix:38 age:120 accuracy:1], [self fix:91 age:0 accuracy:1], [self fix:38 age:0 accuracy:-1]]) {
        [provider request:reply]; [provider locationManager:manager didUpdateLocations:@[bad]];
    }
    [provider request:reply];
    [provider locationManager:manager didFailWithError:[NSError errorWithDomain:kCLErrorDomain code:kCLErrorLocationUnknown userInfo:nil]];
    XCTAssertEqual(errors, 5);
}
- (void)testTimeoutBackgroundCancellationAndRecovery {
    LocationManagerFixture *manager = [LocationManagerFixture new];
    manager.status = kCLAuthorizationStatusAuthorizedWhenInUse;
    BerrryLocationProvider *provider = [[BerrryLocationProvider alloc] initWithManager:manager timeout:0.03];
    XCTestExpectation *timeout = [self expectationWithDescription:@"Location times out"];
    [provider request:^(NSDictionary *result) { XCTAssertTrue([result[@"error"] containsString:@"timed out"]); [timeout fulfill]; }];
    [self waitForExpectations:@[timeout] timeout:2];
    __block int replies = 0;
    [provider request:^(NSDictionary *result) { XCTAssertTrue([result[@"error"] containsString:@"background"]); replies++; }];
    [NSNotificationCenter.defaultCenter postNotificationName:UIApplicationDidEnterBackgroundNotification object:nil];
    XCTAssertEqual(replies, 1);
    [provider request:^(NSDictionary *result) { XCTAssertEqualObjects(result[@"data"][@"lat"], @38); replies++; }];
    [provider locationManager:manager didUpdateLocations:@[[self fix:38 age:0 accuracy:50]]];
    XCTAssertEqual(replies, 2);
    XCTAssertEqual(manager.locationRequests, 3); XCTAssertEqual(manager.stops, 3);
}
- (void)testSimulatorCoreLocationFixture {
    if (![NSProcessInfo.processInfo.environment[@"BERRRY_LOCATION_FIXTURE"] isEqual:@"1"])
        XCTSkip(@"Opt-in simulator location fixture requires granted permission and simctl location");
    BerrryLocationProvider *provider = [BerrryLocationProvider new];
    XCTestExpectation *fix = [self expectationWithDescription:@"Real Core Location callback"];
    [provider request:^(NSDictionary *result) {
        XCTAssertNil(result[@"error"]);
        XCTAssertEqualWithAccuracy([result[@"data"][@"lat"] doubleValue], 37.3318, 0.001);
        XCTAssertEqualWithAccuracy([result[@"data"][@"lng"] doubleValue], -122.0312, 0.001);
        [fix fulfill];
    }];
    [self waitForExpectations:@[fix] timeout:35];
}
@end
