#import "PCMPlayer.h"
#import <AVFoundation/AVFoundation.h>
#import <UIKit/UIKit.h>

@interface BerrryPCMPlayer ()
@property(nonatomic,strong) AVAudioEngine *engine;
@property(nonatomic,strong) AVAudioPlayerNode *node;
@property(nonatomic,strong) NSMutableDictionary<NSNumber *, id> *pending;
@property(nonatomic,strong) NSMutableArray *observers;
@property(nonatomic) NSUInteger sequence, generation;
@property(nonatomic) BOOL ownsSession;
@property(nonatomic,copy) NSString *failure;
@property(nonatomic,strong) dispatch_queue_t queue;
@end
@implementation BerrryPCMPlayer
- (instancetype)init {
    if ((self = [super init])) {
        _pending = [NSMutableDictionary new]; _observers = [NSMutableArray new];
        _queue = dispatch_queue_create("berrry.pcm", dispatch_queue_attr_make_with_qos_class(
            DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
        __weak typeof(self) weak = self;
        for (NSString *name in @[UIApplicationDidEnterBackgroundNotification, AVAudioSessionInterruptionNotification,
            AVAudioSessionMediaServicesWereResetNotification, AVAudioEngineConfigurationChangeNotification, @"BerrryAudioPlaybackWillStart"]) {
            [_observers addObject:[NSNotificationCenter.defaultCenter addObserverForName:name object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
                typeof(self) owner = weak;
                if (!owner) return;
                if ([name isEqual:AVAudioSessionInterruptionNotification] && [note.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue] != AVAudioSessionInterruptionTypeBegan) return;
                id object = note.object;
                dispatch_async(owner.queue, ^{
                    if (!owner.engine) return;
                    if ([name isEqual:AVAudioEngineConfigurationChangeNotification] && object != owner.engine) return;
                    [owner stopHere];
                });
            }]];
        }
    }
    return self;
}
- (void)dealloc {
    for (id observer in _observers) [NSNotificationCenter.defaultCenter removeObserver:observer];
    [_node stop]; [_engine stop];
    for (void (^completion)(NSDictionary *) in _pending.allValues) completion(@{@"error":@"PCM playback stopped"});
    if (_ownsSession) [AVAudioSession.sharedInstance setActive:NO withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation error:nil];
}
- (NSDictionary *)status {
    __block NSDictionary *status;
    dispatch_sync(self.queue, ^{ status = [self statusHere]; });
    return status;
}
- (NSDictionary *)statusHere {
    AVAudioTime *time = self.node.lastRenderTime;
    AVAudioTime *playerTime = time ? [self.node playerTimeForNodeTime:time] : nil;
    return @{@"playing":@(self.engine.isRunning && self.node.isPlaying), @"frames":@(playerTime && playerTime.isSampleTimeValid ? MAX(0, playerTime.sampleTime) : 0),
        @"queued":@(self.pending.count), @"error":self.failure ?: @""};
}
- (void)stop { dispatch_async(self.queue, ^{ [self stopHere]; }); }
- (void)stopHere {
    self.generation++;
    NSArray *callbacks = self.pending.allValues; [self.pending removeAllObjects];
    [self.node stop]; [self.engine stop]; self.node = nil; self.engine = nil;
    if (self.ownsSession) {
        [AVAudioSession.sharedInstance setActive:NO withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation error:nil];
        self.ownsSession = NO;
    }
    for (void (^completion)(NSDictionary *) in callbacks) completion(@{@"error":@"PCM playback stopped"});
}
- (NSDictionary *)start {
    __block NSDictionary *status;
    dispatch_sync(self.queue, ^{ status = [self startHere]; });
    return status;
}
- (NSDictionary *)startHere {
    [self stopHere]; self.failure = nil;
    NSError *error = nil;
    AVAudioSession *session = AVAudioSession.sharedInstance;
    if (![session setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeDefault options:0 error:&error] || ![session setActive:YES error:&error]) {
        self.failure = error.localizedDescription ?: @"Audio output unavailable"; return self.statusHere;
    }
    self.ownsSession = YES;
    self.engine = [AVAudioEngine new]; self.node = [AVAudioPlayerNode new];
    [self.engine attachNode:self.node];
    AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:44100 channels:1];
    [self.engine connect:self.node to:self.engine.mainMixerNode format:format];
    if (![self.engine startAndReturnError:&error]) { [self stopHere]; self.failure = error.localizedDescription; return self.statusHere; }
    [self.node play]; return self.statusHere;
}
- (void)write:(NSData *)data completion:(void (^)(NSDictionary *))completion {
    dispatch_async(self.queue, ^{ [self writeHere:data completion:completion]; });
}
- (void)writeHere:(NSData *)data completion:(void (^)(NSDictionary *))completion {
    if (![data isKindOfClass:NSData.class] || !data.length || data.length % 2 || data.length > 4*1024*1024) { completion(@{@"error":@"Expected bounded mono PCM16 bytes"}); return; }
    if (!self.engine.isRunning || !self.node.isPlaying) { completion(@{@"error":@"PCM playback is not running"}); return; }
    // Buffers not yet played back: a mixer keeps its lead in 20 ms blocks,
    // and completions arrive only after the output latency, so a cap near
    // the lead refuses blocks (a 20 ms hole each); 64 is ~1.3 s.
    if (self.pending.count >= 64) { completion(@{@"error":@"PCM queue is full"}); return; }
    AVAudioFrameCount frames = (AVAudioFrameCount)(data.length / 2);
    AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:44100 channels:1];
    AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:format frameCapacity:frames];
    buffer.frameLength = frames;
    const uint8_t *bytes = data.bytes;
    for (NSUInteger i=0; i<frames; i++) buffer.floatChannelData[0][i] = (int16_t)(bytes[i*2] | (bytes[i*2+1] << 8)) / 32768.0f;
    NSNumber *key = @(++self.sequence); NSUInteger generation = self.generation;
    self.pending[key] = [completion copy];
    __weak typeof(self) weak = self;
    [self.node scheduleBuffer:buffer completionCallbackType:AVAudioPlayerNodeCompletionDataPlayedBack completionHandler:^(AVAudioPlayerNodeCompletionCallbackType type) {
        dispatch_async(weak.queue ?: dispatch_get_main_queue(), ^{
            typeof(self) owner = weak;
            if (!owner || owner.generation != generation) return;
            void (^done)(NSDictionary *) = owner.pending[key];
            [owner.pending removeObjectForKey:key];
            if (done) done(@{@"data":@(frames)});
        });
    }];
}
@end

// ---- the native sink (BerrryHost.pcm_*) ---------------------------------------
#include <stdatomic.h>
#include <mach/mach_time.h>
#include <pthread.h>

#define NRING (1 << 16) /* frames, ~1.5 s */
static int16_t n_ring[NRING];
static _Atomic uint64_t n_wr, n_rd, n_pulled, n_short;
/* The last render: its host time (mach ticks) and n_pulled after it. */
static _Atomic uint64_t n_cb_host, n_cb_pulled;
static _Atomic int n_failed;
static AVAudioEngine *n_engine;
static AVAudioSourceNode *n_node;
static id n_observer;
static double n_latency_frames, n_io_frames;
static uint64_t n_heard;
static mach_timebase_info_data_t n_tb;

static double host_ms(uint64_t t) { return (double)t * n_tb.numer / n_tb.denom / 1e6; }

void berrry_pcm_native_close(void) {
    if (n_observer) { [NSNotificationCenter.defaultCenter removeObserver:n_observer]; n_observer = nil; }
    [n_engine stop];
    n_engine = nil; n_node = nil;
    atomic_store(&n_wr, 0); atomic_store(&n_rd, 0); atomic_store(&n_pulled, 0);
    atomic_store(&n_cb_host, 0); atomic_store(&n_cb_pulled, 0); n_heard = 0;
}

int berrry_pcm_native_open(void) {
    @autoreleasepool {
        berrry_pcm_native_close();
        if (!n_tb.denom) mach_timebase_info(&n_tb);
        atomic_store(&n_failed, 0);
        NSError *error = nil;
        AVAudioSession *session = AVAudioSession.sharedInstance;
        if (![session setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeDefault options:0 error:&error] ||
            ![session setActive:YES error:&error]) {
            NSLog(@"[pcm-native] session: %@", error.localizedDescription);
            return 0;
        }
        AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:44100 channels:1];
        n_node = [[AVAudioSourceNode alloc] initWithFormat:format renderBlock:^OSStatus(BOOL *silence, const AudioTimeStamp *ts, AVAudioFrameCount n, AudioBufferList *abl) {
            float *out = (float *)abl->mBuffers[0].mData;
            uint64_t rd = atomic_load_explicit(&n_rd, memory_order_relaxed);
            uint64_t wr = atomic_load_explicit(&n_wr, memory_order_acquire);
            uint64_t have = wr - rd, take = have < n ? have : n;
            for (uint64_t i = 0; i < take; i++) out[i] = n_ring[(rd + i) & (NRING - 1)] * (1.0f / 32768);
            for (uint64_t i = take; i < n; i++) out[i] = 0;
            if (take < n && wr) atomic_fetch_add_explicit(&n_short, 1, memory_order_relaxed);
            *silence = NO;
            atomic_store_explicit(&n_rd, rd + take, memory_order_release);
            uint64_t p = atomic_fetch_add_explicit(&n_pulled, n, memory_order_relaxed) + n;
            atomic_store_explicit(&n_cb_pulled, p, memory_order_relaxed);
            atomic_store_explicit(&n_cb_host, ts && (ts->mFlags & kAudioTimeStampHostTimeValid) ? ts->mHostTime : mach_absolute_time(), memory_order_release);
            return noErr;
        }];
        n_engine = [AVAudioEngine new];
        [n_engine attachNode:n_node];
        [n_engine connect:n_node to:n_engine.mainMixerNode format:format];
        if (![n_engine startAndReturnError:&error]) {
            NSLog(@"[pcm-native] start: %@", error.localizedDescription);
            berrry_pcm_native_close();
            return 0;
        }
        // What is pulled now reaches the speaker after the output latency
        // plus one IO buffer.
        n_latency_frames = session.outputLatency * 44100;
        n_io_frames = session.IOBufferDuration * 44100;
        n_observer = [NSNotificationCenter.defaultCenter addObserverForName:AVAudioEngineConfigurationChangeNotification
            object:n_engine queue:nil usingBlock:^(NSNotification *note) { (void)note; atomic_store(&n_failed, 1); }];
        NSLog(@"[pcm-native] start: latency %.1f ms, io %.1f ms", n_latency_frames / 44.1, n_io_frames / 44.1);
        return 1;
    }
}

int berrry_pcm_native_write(const int16_t *pcm, int n) {
    uint64_t wr = atomic_load_explicit(&n_wr, memory_order_relaxed);
    uint64_t rd = atomic_load_explicit(&n_rd, memory_order_acquire);
    uint64_t room = NRING - (wr - rd);
    int take = (uint64_t)n < room ? n : (int)room;
    for (int i = 0; i < take; i++) n_ring[(wr + (uint64_t)i) & (NRING - 1)] = pcm[i];
    atomic_store_explicit(&n_wr, wr + (uint64_t)take, memory_order_release);
    return take;
}

int berrry_pcm_native_status(uint64_t *heard, uint32_t *lead) {
    if (!n_engine || atomic_load(&n_failed) || !n_engine.isRunning) return 0;
    uint64_t host = atomic_load_explicit(&n_cb_host, memory_order_acquire);
    uint64_t at = atomic_load_explicit(&n_cb_pulled, memory_order_relaxed);
    uint64_t pulled = atomic_load(&n_pulled);
    double h = 0;
    if (host) {
        double dt = host_ms(mach_absolute_time()) - host_ms(host);
        if (dt < 0) dt = 0;
        h = (double)at - n_latency_frames - n_io_frames + dt * 44.1;
    }
    uint64_t hh = h > 0 ? (uint64_t)h : 0;
    if (hh > pulled) hh = pulled;
    if (hh < n_heard) hh = n_heard;
    n_heard = hh;
    *heard = hh;
    *lead = (uint32_t)(pulled - hh + (uint64_t)n_io_frames);
    return 1;
}

void berrry_pcm_native_thread_begin(void) {
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
}
