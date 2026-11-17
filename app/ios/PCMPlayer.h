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

/* The native PCM sink (BerrryHost.pcm_*, engine/berrry_host.h) for the wine
 * guest's C mixer (engine/wine/wine_audio.c): an AVAudioSourceNode pulling
 * 44.1 kHz mono from a lock-free ring a C thread fills. The render block
 * reads only the ring and atomics. Called from the mixer thread only. */
#include <stdint.h>
int berrry_pcm_native_open(void);
int berrry_pcm_native_write(const int16_t *pcm, int n);
int berrry_pcm_native_status(uint64_t *heard, uint32_t *lead);
void berrry_pcm_native_close(void);
void berrry_pcm_native_thread_begin(void);
