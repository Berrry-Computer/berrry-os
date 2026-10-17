#import <EventKit/EventKit.h>
@interface BerrryCalendarProvider : NSObject
@property(atomic,readonly) NSUInteger revision;
- (instancetype)initWithStore:(EKEventStore *)store;
- (void)request:(NSString *)method arguments:(NSArray *)arguments completion:(void (^)(NSDictionary *))completion;
@end
