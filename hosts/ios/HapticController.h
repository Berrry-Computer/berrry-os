#import <Foundation/Foundation.h>
#import <CoreHaptics/CoreHaptics.h>
@interface BerrryHapticController : NSObject
+ (BOOL)supported;
+ (CHHapticPattern *)patternForTimings:(NSArray *)timings error:(NSError **)error;
- (BOOL)play:(NSArray *)timings;
- (void)stop;
@end
