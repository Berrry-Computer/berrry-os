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
    if (self.pending.count >= 8) { completion(@{@"error":@"PCM queue is full"}); return; }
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
