#import <Foundation/Foundation.h>
/* Owns its AVAudioEngine on a private serial queue: starting it is an IPC
 * to the audio server (about 150ms on an iPad), so the JS thread calls in
 * directly and main never waits. start/status wait for that queue; stop and
 * write only queue their work, so they are safe from main. */
@interface BerrryPCMPlayer : NSObject
- (NSDictionary *)start;
- (NSDictionary *)status;
- (void)stop;
- (void)write:(NSData *)data completion:(void (^)(NSDictionary *))completion;
@end
