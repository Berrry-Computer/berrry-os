#import "AlarmProvider.h"
#import <math.h>
@interface BerrryAlarmProvider ()
@property(nonatomic,strong) UNUserNotificationCenter *center;
@property(nonatomic,strong) NSUserDefaults *defaults;
@property(nonatomic,copy) NSString *namespace;
@property(nonatomic,strong) NSMutableArray *tasks;
@property(nonatomic) BOOL busy;
@end
@implementation BerrryAlarmProvider
- (instancetype)initWithCenter:(UNUserNotificationCenter *)center defaults:(NSUserDefaults *)defaults namespace:(NSString *)namespace {
    if ((self = [super init])) {
        _center = center; _defaults = defaults; _namespace = [namespace copy]; _tasks = [NSMutableArray new];
        center.delegate = self;
    }
    return self;
}
- (NSArray *)alarms {
    NSMutableArray *alarms = [[self.defaults arrayForKey:self.namespace] mutableCopy] ?: [NSMutableArray new];
    for (NSUInteger i=0;i<alarms.count;i++) {
        NSDictionary *alarm = alarms[i];
        if ([alarm[@"repeat"] isEqual:@"once"] && [alarm[@"enabled"] boolValue] && [alarm[@"nextFire"] doubleValue] <= NSDate.date.timeIntervalSince1970) {
            NSMutableDictionary *updated = [alarm mutableCopy]; updated[@"enabled"] = @NO; alarms[i] = updated;
        }
    }
    [self.defaults setObject:alarms forKey:self.namespace]; return alarms;
}
- (NSArray *)identifiers:(NSString *)identifier {
    NSMutableArray *ids = [NSMutableArray arrayWithObject:identifier];
    for (int day=1;day<=7;day++) [ids addObject:[identifier stringByAppendingFormat:@".%d", day]];
    return ids;
}
- (void)next {
    if (self.busy || !self.tasks.count) return;
    self.busy = YES;
    void (^task)(void) = self.tasks.firstObject; [self.tasks removeObjectAtIndex:0]; task();
}
- (void)request:(NSString *)operation arguments:(NSArray *)arguments completion:(void (^)(NSDictionary *))completion {
    if (self.tasks.count >= 32) { completion(@{@"error":@"Too many pending alarm changes"}); return; }
    [self.tasks addObject:[^{
        [self run:operation arguments:arguments completion:^(NSDictionary *result) {
            completion(result); self.busy = NO; [self next];
        }];
    } copy]];
    [self next];
}
- (void)run:(NSString *)operation arguments:(NSArray *)arguments completion:(void (^)(NSDictionary *))completion {
    NSDictionary *args = [arguments.firstObject isKindOfClass:NSDictionary.class] ? arguments.firstObject : @{};
    if ([operation isEqual:@"list"] && ![self.defaults objectForKey:self.namespace] && [args[@"legacy"] isKindOfClass:NSArray.class]) {
        NSMutableArray *imported = [NSMutableArray new];
        for (id value in args[@"legacy"]) {
            if (![value isKindOfClass:NSDictionary.class] || imported.count >= 32) continue;
            NSNumber *h=value[@"hour"], *m=value[@"minute"];
            if (![h isKindOfClass:NSNumber.class] || ![m isKindOfClass:NSNumber.class] || h.integerValue<0 || h.integerValue>23 || m.integerValue<0 || m.integerValue>59) continue;
            NSString *repeat = [@[@"once",@"daily",@"weekdays"] containsObject:value[@"repeat"] ?: @""] ? value[@"repeat"] : @"daily";
            NSString *label = [value[@"label"] isKindOfClass:NSString.class] ? value[@"label"] : @"";
            [imported addObject:@{@"id":[self.namespace stringByAppendingFormat:@".%@",NSUUID.UUID.UUIDString], @"hour":h, @"minute":m, @"repeat":repeat, @"label":label, @"enabled":@NO, @"imported":@YES}];
        }
        [self.defaults setObject:imported forKey:self.namespace];
    }
    NSMutableArray *alarms = [self.alarms mutableCopy];
    if ([operation isEqual:@"scheduleAt"] || [operation isEqual:@"cancelAt"]) {
        NSString *tag = args[@"tag"];
        if (![@[@"timer", @"snooze"] containsObject:tag ?: @""]) { completion(@{@"error":@"Invalid alert kind"}); return; }
        NSString *key = [self.namespace stringByAppendingFormat:@".%@",tag];
        if ([operation isEqual:@"cancelAt"]) {
            [self.center removePendingNotificationRequestsWithIdentifiers:@[key]];
            [self.center removeDeliveredNotificationsWithIdentifiers:@[key]];
            completion(@{@"data":@YES}); return;
        }
        NSNumber *at = args[@"at"];
        double delay = [at isKindOfClass:NSNumber.class] ? at.doubleValue/1000 - NSDate.date.timeIntervalSince1970 : -1;
        if (!isfinite(delay) || delay <= 0 || delay > 366*86400) { completion(@{@"error":@"Invalid alert time"}); return; }
        [self.center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound completionHandler:^(BOOL granted, NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (!granted) { completion(@{@"error":error.localizedDescription ?: @"Notifications denied. Enable them in Settings."}); return; }
                double remaining = at.doubleValue/1000 - NSDate.date.timeIntervalSince1970;
                if (remaining <= 0) { completion(@{@"error":@"Alert time has already passed"}); return; }
                UNMutableNotificationContent *content = [UNMutableNotificationContent new];
                content.title = [tag isEqual:@"timer"] ? @"Timer finished" : @"Berrry alarm";
                content.body = [tag isEqual:@"timer"] ? @"Your countdown is complete." : @"Snooze finished.";
                content.sound = UNNotificationSound.defaultSound;
                content.userInfo = @{@"kind":tag};
                UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:key content:content trigger:[UNTimeIntervalNotificationTrigger triggerWithTimeInterval:MAX(1,remaining) repeats:NO]];
                [self.center addNotificationRequest:request withCompletionHandler:^(NSError *scheduleError) {
                    dispatch_async(dispatch_get_main_queue(), ^{ completion(scheduleError ? @{@"error":scheduleError.localizedDescription} : @{@"data":@YES}); });
                }];
            });
        }];
        return;
    }
    if ([operation isEqual:@"list"]) { completion(@{@"data":alarms}); return; }
    NSString *identifier = [args[@"id"] isKindOfClass:NSString.class] ? args[@"id"] : @"";
    NSUInteger index = [alarms indexOfObjectPassingTest:^BOOL(NSDictionary *item, NSUInteger idx, BOOL *stop) { return [item[@"id"] isEqual:identifier]; }];
    if ([operation isEqual:@"remove"]) {
        if (index == NSNotFound) { completion(@{@"error":@"Alarm no longer exists"}); return; }
        [self.center removePendingNotificationRequestsWithIdentifiers:[self identifiers:identifier]];
        [self.center removeDeliveredNotificationsWithIdentifiers:[self identifiers:identifier]];
        [alarms removeObjectAtIndex:index]; [self.defaults setObject:alarms forKey:self.namespace];
        completion(@{@"data":alarms}); return;
    }
    NSMutableDictionary *alarm;
    if ([operation isEqual:@"add"]) {
        NSNumber *hour = args[@"hour"], *minute = args[@"minute"];
        if (![hour isKindOfClass:NSNumber.class] || ![minute isKindOfClass:NSNumber.class] ||
            hour.doubleValue != hour.integerValue || minute.doubleValue != minute.integerValue ||
            hour.integerValue < 0 || hour.integerValue > 23 || minute.integerValue < 0 || minute.integerValue > 59) {
            completion(@{@"error":@"Choose a valid hour and minute"}); return;
        }
        if (alarms.count >= 32) { completion(@{@"error":@"Maximum 32 alarms"}); return; }
        identifier = [self.namespace stringByAppendingFormat:@".%@", NSUUID.UUID.UUIDString];
        NSString *repeat = [args[@"repeat"] isKindOfClass:NSString.class] ? args[@"repeat"] : @"daily";
        if (![@[@"once", @"daily", @"weekdays"] containsObject:repeat]) { completion(@{@"error":@"Invalid alarm repeat"}); return; }
        NSString *label = [args[@"label"] isKindOfClass:NSString.class] ? args[@"label"] : @"";
        if (label.length > 100) label = [label substringToIndex:100];
        alarm = [@{@"id":identifier, @"hour":hour, @"minute":minute, @"enabled":@YES, @"label":label, @"repeat":repeat} mutableCopy];
        [alarms addObject:alarm];
    } else if ([operation isEqual:@"toggle"] && index != NSNotFound && [args[@"enabled"] isKindOfClass:NSNumber.class]) {
        alarm = [alarms[index] mutableCopy]; alarm[@"enabled"] = @([args[@"enabled"] boolValue]); [alarm removeObjectForKey:@"imported"]; alarms[index] = alarm;
    } else { completion(@{@"error":@"Unknown alarm or operation"}); return; }
    [alarms sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
        return [@([a[@"hour"] integerValue]*60 + [a[@"minute"] integerValue]) compare:@([b[@"hour"] integerValue]*60 + [b[@"minute"] integerValue])];
    }];
    if (![alarm[@"enabled"] boolValue]) {
        [self.center removePendingNotificationRequestsWithIdentifiers:[self identifiers:identifier]];
        [self.center removeDeliveredNotificationsWithIdentifiers:[self identifiers:identifier]];
        [self.defaults setObject:alarms forKey:self.namespace]; completion(@{@"data":alarms}); return;
    }
    NSUInteger count = 0;
    for (NSDictionary *entry in alarms) if ([entry[@"enabled"] boolValue]) count += [entry[@"repeat"] isEqual:@"weekdays"] ? 5 : 1;
    if (count > 60) { completion(@{@"error":@"Too many scheduled alarm alerts"}); return; }
    [self.center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound completionHandler:^(BOOL granted, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!granted) { completion(@{@"error":error.localizedDescription ?: @"Notifications denied. Enable them in Settings."}); return; }
            UNMutableNotificationContent *content = [UNMutableNotificationContent new];
            content.title = [alarm[@"label"] length] ? alarm[@"label"] : @"Berrry alarm";
            content.body = [NSString stringWithFormat:@"%02ld:%02ld", (long)[alarm[@"hour"] integerValue], (long)[alarm[@"minute"] integerValue]];
            content.sound = UNNotificationSound.defaultSound;
            content.userInfo = @{@"kind":@"alarm", @"hour":alarm[@"hour"], @"minute":alarm[@"minute"], @"label":alarm[@"label"], @"repeat":alarm[@"repeat"], @"id":identifier};
            NSArray *days = [alarm[@"repeat"] isEqual:@"weekdays"] ? @[@2,@3,@4,@5,@6] : @[@0];
            dispatch_group_t group = dispatch_group_create();
            __block NSError *failure;
            [alarm removeObjectForKey:@"nextFire"];
            for (NSNumber *day in days) {
                NSDateComponents *date = [NSDateComponents new];
                date.hour = [alarm[@"hour"] integerValue]; date.minute = [alarm[@"minute"] integerValue];
                if (day.integerValue) date.weekday = day.integerValue;
                UNCalendarNotificationTrigger *trigger = [UNCalendarNotificationTrigger triggerWithDateMatchingComponents:date repeats:![alarm[@"repeat"] isEqual:@"once"]];
                NSTimeInterval nextFire = trigger.nextTriggerDate.timeIntervalSince1970;
                if (!alarm[@"nextFire"] || nextFire < [alarm[@"nextFire"] doubleValue]) alarm[@"nextFire"] = @(nextFire);
                NSString *requestID = day.integerValue ? [identifier stringByAppendingFormat:@".%@",day] : identifier;
                UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:requestID content:content trigger:trigger];
                dispatch_group_enter(group);
                [self.center addNotificationRequest:request withCompletionHandler:^(NSError *scheduleError) {
                    dispatch_async(dispatch_get_main_queue(), ^{ if (scheduleError) failure = scheduleError; dispatch_group_leave(group); });
                }];
            }
            dispatch_group_notify(group, dispatch_get_main_queue(), ^{
                if (failure) {
                    [self.center removePendingNotificationRequestsWithIdentifiers:[self identifiers:identifier]];
                    completion(@{@"error":failure.localizedDescription}); return;
                }
                [self.defaults setObject:alarms forKey:self.namespace]; completion(@{@"data":alarms});
            });
        });
    }];
}
- (void)openRequest:(UNNotificationRequest *)request action:(NSString *)action {
    if (![action isEqual:UNNotificationDefaultActionIdentifier] ||
        ![request.identifier hasPrefix:[self.namespace stringByAppendingString:@"."]]) return;
    NSDictionary *info = request.content.userInfo;
    if (!info[@"kind"]) {
        if ([request.identifier isEqual:[self.namespace stringByAppendingString:@".timer"]]) info = @{@"kind":@"timer"};
        else if ([request.identifier isEqual:[self.namespace stringByAppendingString:@".snooze"]]) info = @{@"kind":@"snooze"};
        else for (NSDictionary *alarm in self.alarms) {
            if ([[self identifiers:alarm[@"id"]] containsObject:request.identifier]) {
                NSMutableDictionary *payload = [alarm mutableCopy]; payload[@"kind"] = @"alarm"; info = payload; break;
            }
        }
    }
    if (![@[@"alarm",@"timer",@"snooze"] containsObject:info[@"kind"] ?: @""]) return;
    if (self.notificationOpened) self.notificationOpened(info);
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)center didReceiveNotificationResponse:(UNNotificationResponse *)response withCompletionHandler:(void (^)(void))completionHandler {
    dispatch_async(dispatch_get_main_queue(), ^{
        [self openRequest:response.notification.request action:response.actionIdentifier];
        completionHandler();
    });
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)center willPresentNotification:(UNNotification *)notification withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completionHandler {
    completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound);
}
@end
