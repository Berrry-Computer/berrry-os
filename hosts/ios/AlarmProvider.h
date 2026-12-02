#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
@interface BerrryAlarmProvider : NSObject <UNUserNotificationCenterDelegate>
@property(nonatomic,copy) void (^notificationOpened)(NSDictionary *payload);
- (instancetype)initWithCenter:(UNUserNotificationCenter *)center defaults:(NSUserDefaults *)defaults namespace:(NSString *)namespace;
- (void)request:(NSString *)operation arguments:(NSArray *)arguments completion:(void (^)(NSDictionary *))completion;
@end
