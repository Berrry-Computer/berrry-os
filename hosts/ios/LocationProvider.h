#import <CoreLocation/CoreLocation.h>

typedef void (^BerrryLocationReply)(NSDictionary *result);

// Main-thread-only, foreground, one-shot location service.
@interface BerrryLocationProvider : NSObject <CLLocationManagerDelegate>
- (instancetype)initWithManager:(CLLocationManager *)manager timeout:(NSTimeInterval)timeout;
- (NSDictionary *)lastKnown;
- (void)request:(BerrryLocationReply)reply;
@end
