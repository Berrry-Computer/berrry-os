#import "LocationProvider.h"
#import <UIKit/UIKit.h>

@interface BerrryLocationProvider ()
@property(nonatomic,strong) CLLocationManager *manager;
@property(nonatomic,strong) CLLocation *latest;
@property(nonatomic,strong) NSMutableArray<BerrryLocationReply> *requests;
@property(nonatomic,strong) NSTimer *timer;
@property(nonatomic) NSTimeInterval timeout;
@property(nonatomic) BOOL locating;
@end

@implementation BerrryLocationProvider
- (instancetype)init { return [self initWithManager:[CLLocationManager new] timeout:30]; }
- (instancetype)initWithManager:(CLLocationManager *)manager timeout:(NSTimeInterval)timeout {
    if ((self = [super init])) {
        _manager = manager; _timeout = timeout;
        _requests = [NSMutableArray array];
        manager.delegate = self;
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters;
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(background:)
            name:UIApplicationDidEnterBackgroundNotification object:nil];
    }
    return self;
}
- (void)dealloc {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [_timer invalidate]; _manager.delegate = nil; [_manager stopUpdatingLocation];
}
- (BOOL)authorized {
    CLAuthorizationStatus status = self.manager.authorizationStatus;
    return status == kCLAuthorizationStatusAuthorizedWhenInUse || status == kCLAuthorizationStatusAuthorizedAlways;
}
static NSDictionary *failure(NSString *message) { return @{@"error":message}; }
static BOOL validLocation(CLLocation *location) {
    return location && CLLocationCoordinate2DIsValid(location.coordinate) &&
        isfinite(location.horizontalAccuracy) && location.horizontalAccuracy >= 0 &&
        isfinite(location.timestamp.timeIntervalSince1970) && location.timestamp.timeIntervalSinceNow <= 5;
}
static NSDictionary *locationResult(CLLocation *location, BOOL fresh) {
    return @{@"data":@{@"lat":@(location.coordinate.latitude), @"lng":@(location.coordinate.longitude),
        @"acc":@(location.horizontalAccuracy), @"time":@(location.timestamp.timeIntervalSince1970 * 1000),
        @"age":@(MAX(0, -location.timestamp.timeIntervalSinceNow * 1000)),
        @"src":@"corelocation", @"provider":@"corelocation", @"fresh":@(fresh)}};
}
- (NSDictionary *)lastKnown {
    if (![self authorized]) return failure(@"Location permission is not granted");
    CLLocation *location = self.manager.location;
    if (!validLocation(location) || (self.latest && [self.latest.timestamp compare:location.timestamp] == NSOrderedDescending)) location = self.latest;
    return validLocation(location) ? locationResult(location, NO) : failure(@"No cached location available");
}
- (void)finish:(NSDictionary *)result {
    NSArray *replies = [self.requests copy]; [self.requests removeAllObjects];
    [self.timer invalidate]; self.timer = nil; self.locating = NO;
    [self.manager stopUpdatingLocation];
    for (BerrryLocationReply reply in replies) reply(result);
}
- (void)background:(NSNotification *)notification {
    if (self.requests.count) [self finish:failure(@"Location request cancelled in background")];
}
- (void)beginIfAuthorized {
    if (!self.requests.count) return;
    if ([self authorized]) {
        if (!self.locating) { self.locating = YES; [self.manager requestLocation]; }
    } else if (self.manager.authorizationStatus != kCLAuthorizationStatusNotDetermined) {
        self.latest = nil;
        [self finish:failure(@"Location permission denied or restricted")];
    }
}
- (void)request:(BerrryLocationReply)reply {
    if (UIApplication.sharedApplication.applicationState == UIApplicationStateBackground) {
        reply(failure(@"Location requires the app in foreground")); return;
    }
    if (self.requests.count >= 16) { reply(failure(@"Too many pending location requests")); return; }
    [self.requests addObject:[reply copy]];
    if (self.requests.count > 1) return;
    __weak typeof(self) weakSelf = self;
    self.timer = [NSTimer timerWithTimeInterval:self.timeout repeats:NO block:^(NSTimer *timer) {
        [weakSelf finish:failure(@"Location request timed out")];
    }];
    [NSRunLoop.mainRunLoop addTimer:self.timer forMode:NSRunLoopCommonModes];
    if (self.manager.authorizationStatus == kCLAuthorizationStatusNotDetermined)
        [self.manager requestWhenInUseAuthorization];
    else [self beginIfAuthorized];
}
- (void)locationManagerDidChangeAuthorization:(CLLocationManager *)manager {
    if (![self authorized]) self.latest = nil;
    [self beginIfAuthorized];
}
- (void)locationManager:(CLLocationManager *)manager didUpdateLocations:(NSArray<CLLocation *> *)locations {
    if (!self.requests.count || ![self authorized]) return;
    CLLocation *newest = nil;
    for (CLLocation *location in locations) {
        if (validLocation(location) && (!newest || [location.timestamp compare:newest.timestamp] == NSOrderedDescending)) newest = location;
    }
    if (!newest || newest.timestamp.timeIntervalSinceNow < -60) {
        [self finish:failure(@"No recent location available")]; return;
    }
    self.latest = newest;
    [self finish:locationResult(newest, YES)];
}
- (void)locationManager:(CLLocationManager *)manager didFailWithError:(NSError *)error {
    if (self.requests.count) [self finish:failure(error.localizedDescription ?: @"Location unavailable")];
}
@end
