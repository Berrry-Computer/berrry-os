#import <Foundation/Foundation.h>

// Main-thread transport and queue scheduler. JS mirrors track metadata/state.
@interface BerrryAudioPlayer : NSObject
- (id)perform:(NSString *)operation arguments:(NSArray *)arguments;
@end
