#import <Foundation/Foundation.h>
@interface BerrryPCMPlayer : NSObject
- (NSDictionary *)start;
- (NSDictionary *)status;
- (void)stop;
- (void)write:(NSData *)data completion:(void (^)(NSDictionary *))completion;
@end
