#import <XCTest/XCTest.h>
#import "../AlarmProvider.h"
@interface BerrryAlarmProvider (Testing)
- (void)openRequest:(UNNotificationRequest *)request action:(NSString *)action;
@end
@interface AlarmCenterFixture : NSObject
@property(nonatomic,weak) id delegate;
@property(nonatomic) BOOL denied, failAdd;
@property(nonatomic,strong) NSMutableDictionary *requests;
@end
@implementation AlarmCenterFixture
- (instancetype)init { if ((self=[super init])) _requests=[NSMutableDictionary new]; return self; }
- (void)requestAuthorizationWithOptions:(UNAuthorizationOptions)options completionHandler:(void (^)(BOOL,NSError *))completion { completion(!self.denied,nil); }
- (void)addNotificationRequest:(UNNotificationRequest *)request withCompletionHandler:(void (^)(NSError *))completion {
    if (!self.failAdd) self.requests[request.identifier]=request;
    completion(self.failAdd ? [NSError errorWithDomain:@"fixture" code:1 userInfo:@{NSLocalizedDescriptionKey:@"Schedule failed"}] : nil);
}
- (void)removePendingNotificationRequestsWithIdentifiers:(NSArray *)identifiers { [self.requests removeObjectsForKeys:identifiers]; }
- (void)removeDeliveredNotificationsWithIdentifiers:(NSArray *)identifiers {}
@end
@interface AlarmProviderTests : XCTestCase
@property(nonatomic,strong) AlarmCenterFixture *center;
@property(nonatomic,strong) NSUserDefaults *defaults;
@property(nonatomic,strong) BerrryAlarmProvider *provider;
@property(nonatomic,copy) NSString *suite;
@end
@implementation AlarmProviderTests
- (void)setUp {
    self.suite = NSUUID.UUID.UUIDString;
    self.defaults = [[NSUserDefaults alloc] initWithSuiteName:self.suite];
    self.center = [AlarmCenterFixture new];
    self.provider = [[BerrryAlarmProvider alloc] initWithCenter:(id)self.center defaults:self.defaults namespace:@"test.alarms"];
}
- (void)tearDown { [self.defaults removePersistentDomainForName:self.suite]; }
- (NSDictionary *)run:(NSString *)operation args:(NSDictionary *)args {
    XCTestExpectation *done=[self expectationWithDescription:operation]; __block NSDictionary *reply;
    [self.provider request:operation arguments:@[args ?: @{}] completion:^(NSDictionary *result) { reply=result; [done fulfill]; }];
    [self waitForExpectationsWithTimeout:3 handler:nil]; return reply;
}
- (void)testDailyWeekdaysDisableDeleteAndPersistence {
    NSArray *alarms=[self run:@"add" args:@{@"hour":@8,@"minute":@30,@"repeat":@"weekdays",@"label":@"Wake"}][@"data"];
    XCTAssertEqual(alarms.count,1); XCTAssertEqual(self.center.requests.count,5);
    NSMutableSet *days=[NSMutableSet new];
    for (UNNotificationRequest *request in self.center.requests.allValues) {
        UNCalendarNotificationTrigger *trigger=(id)request.trigger;
        XCTAssertTrue(trigger.repeats); XCTAssertEqual(trigger.dateComponents.hour,8); XCTAssertEqual(trigger.dateComponents.minute,30);
        XCTAssertEqualObjects(request.content.title,@"Wake"); XCTAssertNotNil(request.content.sound);
        [days addObject:@(trigger.dateComponents.weekday)];
    }
    XCTAssertEqualObjects(days,([NSSet setWithArray:@[@2,@3,@4,@5,@6]]));
    NSString *identifier=alarms[0][@"id"];
    [self run:@"toggle" args:@{@"id":identifier,@"enabled":@NO}]; XCTAssertEqual(self.center.requests.count,0);
    self.provider=[[BerrryAlarmProvider alloc] initWithCenter:(id)self.center defaults:self.defaults namespace:@"test.alarms"];
    XCTAssertEqualObjects([self run:@"list" args:nil][@"data"][0][@"enabled"],@NO);
    [self run:@"toggle" args:@{@"id":identifier,@"enabled":@YES}]; XCTAssertEqual(self.center.requests.count,5);
    [self run:@"remove" args:@{@"id":identifier}]; XCTAssertEqual(self.center.requests.count,0);
    XCTAssertEqual([[self run:@"list" args:nil][@"data"] count],0);
}
- (void)testDenialFailureAndOneTimeExpiry {
    self.center.denied=YES;
    XCTAssertNotNil(([self run:@"add" args:@{@"hour":@8,@"minute":@0}][@"error"]));
    XCTAssertEqual([[self run:@"list" args:nil][@"data"] count],0);
    self.center.denied=NO; self.center.failAdd=YES;
    XCTAssertNotNil(([self run:@"add" args:@{@"hour":@8,@"minute":@0,@"repeat":@"weekdays"}][@"error"]));
    XCTAssertEqual(self.center.requests.count,0); XCTAssertEqual([[self run:@"list" args:nil][@"data"] count],0);
    self.center.failAdd=NO;
    NSArray *alarms=[self run:@"add" args:@{@"hour":@8,@"minute":@0,@"repeat":@"once"}][@"data"];
    UNNotificationRequest *request=self.center.requests.allValues.firstObject; XCTAssertFalse(request.trigger.repeats);
    NSMutableDictionary *expired=[alarms[0] mutableCopy]; expired[@"nextFire"]=@0;
    [self.defaults setObject:@[expired] forKey:@"test.alarms"];
    XCTAssertEqualObjects([self run:@"list" args:nil][@"data"][0][@"enabled"],@NO);
}
- (void)testLegacyImportPreservesTimeLabelAndRepeatWithoutScheduling {
    NSArray *legacy = @[@{@"id":@1,@"hour":@7,@"minute":@45,@"label":@"Old alarm",@"repeat":@"weekdays",@"enabled":@YES}];
    NSArray *alarms = [self run:@"list" args:@{@"legacy":legacy}][@"data"];
    XCTAssertEqual(alarms.count,1); XCTAssertEqualObjects(alarms[0][@"label"],@"Old alarm");
    XCTAssertEqualObjects(alarms[0][@"minute"],@45); XCTAssertEqualObjects(alarms[0][@"enabled"],@NO);
    XCTAssertEqual(self.center.requests.count,0);
    XCTAssertEqual([[self run:@"list" args:@{@"legacy":legacy}][@"data"] count],1);
}
- (void)testRealNotificationStoreRoundTrip {
#if TARGET_OS_SIMULATOR
    XCTSkipUnless([NSProcessInfo.processInfo.environment[@"BERRRY_ALARMS_LIVE"] isEqual:@"1"], @"Opt-in notification store test");
    UNUserNotificationCenter *center=UNUserNotificationCenter.currentNotificationCenter;
    XCTestExpectation *settingsDone=[self expectationWithDescription:@"authorization"];
    __block UNAuthorizationStatus authorization;
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) { authorization=settings.authorizationStatus; [settingsDone fulfill]; }];
    [self waitForExpectationsWithTimeout:3 handler:nil];
    XCTSkipUnless(authorization==UNAuthorizationStatusAuthorized, @"Grant notifications through the Clock UI test first");
    NSString *namespace=[@"com.berrry.test.alarms." stringByAppendingString:NSUUID.UUID.UUIDString];
    self.provider=[[BerrryAlarmProvider alloc] initWithCenter:center defaults:self.defaults namespace:namespace];
    __block NSArray *requests;
    @try {
        NSArray *alarms=[self run:@"add" args:@{@"hour":@9,@"minute":@17,@"repeat":@"weekdays",@"label":@"Berrry test"}][@"data"];
        XCTAssertEqual(alarms.count,1);
        XCTestExpectation *read=[self expectationWithDescription:@"pending requests"];
        [center getPendingNotificationRequestsWithCompletionHandler:^(NSArray *items) { requests=items; [read fulfill]; }];
        [self waitForExpectationsWithTimeout:3 handler:nil];
        NSUInteger count=0;
        for (UNNotificationRequest *request in requests) if ([request.identifier hasPrefix:namespace]) {
            count++; XCTAssertTrue(request.trigger.repeats);
            XCTAssertEqual([(UNCalendarNotificationTrigger *)request.trigger dateComponents].hour,9);
            XCTAssertEqualObjects(request.content.title,@"Berrry test");
        }
        XCTAssertEqual(count,5);
        if (alarms.count) [self run:@"remove" args:@{@"id":alarms[0][@"id"]}];
        XCTestExpectation *removed=[self expectationWithDescription:@"removed"];
        [center getPendingNotificationRequestsWithCompletionHandler:^(NSArray *items) {
            for (UNNotificationRequest *request in items) XCTAssertFalse([request.identifier hasPrefix:namespace]);
            [removed fulfill];
        }];
        [self waitForExpectationsWithTimeout:3 handler:nil];
    } @finally {
        NSMutableArray *ids=[NSMutableArray new];
        for (UNNotificationRequest *request in requests) if ([request.identifier hasPrefix:namespace]) [ids addObject:request.identifier];
        [center removePendingNotificationRequestsWithIdentifiers:ids];
        [center removeDeliveredNotificationsWithIdentifiers:ids];
    }
#else
    XCTSkip(@"Notification store test is simulator-only");
#endif
}
- (void)testNotificationTapRoutesOwnedDefaultActionsAndLegacyRequests {
    NSArray *alarms = [self run:@"add" args:@{@"hour":@8,@"minute":@0,@"label":@"Wake",@"repeat":@"weekdays"}][@"data"];
    __block NSDictionary *opened;
    self.provider.notificationOpened = ^(NSDictionary *payload) { opened=payload; };
    UNNotificationRequest *request=self.center.requests.allValues.firstObject;
    [self.provider openRequest:request action:UNNotificationDismissActionIdentifier]; XCTAssertNil(opened);
    [self.provider openRequest:request action:UNNotificationDefaultActionIdentifier];
    XCTAssertEqualObjects(opened[@"kind"],@"alarm"); XCTAssertEqualObjects(opened[@"id"],alarms[0][@"id"]);
    opened=nil;
    UNMutableNotificationContent *content=[UNMutableNotificationContent new];
    content.userInfo=@{@"kind":@"timer"};
    [self.provider openRequest:[UNNotificationRequest requestWithIdentifier:@"other.namespace.timer" content:content trigger:nil] action:UNNotificationDefaultActionIdentifier];
    XCTAssertNil(opened);
    content.userInfo=@{};
    [self.provider openRequest:[UNNotificationRequest requestWithIdentifier:request.identifier content:content trigger:nil] action:UNNotificationDefaultActionIdentifier];
    XCTAssertEqualObjects(opened[@"label"],@"Wake");
    [self.provider openRequest:[UNNotificationRequest requestWithIdentifier:@"test.alarms.timer" content:content trigger:nil] action:UNNotificationDefaultActionIdentifier];
    XCTAssertEqualObjects(opened[@"kind"],@"timer");
}
- (void)testTimerSnoozeAndInvalidInput {
    XCTAssertNotNil(([self run:@"add" args:@{@"hour":@24,@"minute":@0}][@"error"]));
    for (NSString *tag in @[@"timer",@"snooze"]) {
        XCTAssertEqualObjects(([self run:@"scheduleAt" args:@{@"tag":tag,@"at":@((NSDate.date.timeIntervalSince1970+60)*1000)}][@"data"]),@YES);
        UNNotificationRequest *request=self.center.requests[[NSString stringWithFormat:@"test.alarms.%@",tag]];
        XCTAssertFalse(request.trigger.repeats);
        XCTAssertEqualWithAccuracy([(UNTimeIntervalNotificationTrigger *)request.trigger timeInterval],60,1);
        [self run:@"cancelAt" args:@{@"tag":tag}]; XCTAssertEqual(self.center.requests.count,0);
    }
    XCTAssertNotNil(([self run:@"scheduleAt" args:@{@"tag":@"timer",@"at":@0}][@"error"]));
}
@end
