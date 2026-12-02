#import <Foundation/Foundation.h>

// Main-thread control; the engine tap only writes a bounded sample window.
@interface BerrryAudioCapture : NSObject
- (instancetype)initWithDirectory:(NSString *)directory;
- (id)perform:(NSString *)operation arguments:(NSArray *)arguments;
- (void)stop;
@end
