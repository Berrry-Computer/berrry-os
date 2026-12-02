#import "AudioPlayer.h"
#import "Runtime.h"
#import <AVFoundation/AVFoundation.h>
#import <MediaPlayer/MediaPlayer.h>
#import <math.h>
#import <stdatomic.h>
#if DEBUG
#import <UIKit/UIKit.h>
#endif

// Final URLs of the streams one tap away (the radio's next/prev and page). A
// station URL often redirects (Deutschlandfunk: 302 to a CDN host with a
// session token); following that hop ahead of time also leaves DNS and the
// TLS session warm. Only the response headers are read: the request is
// cancelled the moment they arrive, so nothing is buffered and nothing keeps
// downloading.
static const NSTimeInterval kResolveTTL = 180;
@interface BerrryStreamResolver : NSObject <NSURLSessionDataDelegate>
@property(nonatomic,strong) NSURLSession *session;
@property(nonatomic,strong) NSMutableDictionary<NSString *, NSArray *> *resolved;   // url -> @[final, date]
@property(nonatomic,strong) NSMutableSet<NSString *> *inflight;
@end
@implementation BerrryStreamResolver
- (instancetype)init {
    if ((self = [super init])) {
        NSURLSessionConfiguration *config = NSURLSessionConfiguration.defaultSessionConfiguration;
        config.timeoutIntervalForRequest = 4;
        _session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:NSOperationQueue.mainQueue];
        _resolved = [NSMutableDictionary dictionary]; _inflight = [NSMutableSet set];
    }
    return self;
}
- (void)invalidate { [self.session invalidateAndCancel]; }
- (BOOL)fresh:(NSString *)source age:(NSTimeInterval)age {
    NSArray *entry = self.resolved[source];
    return entry && -[entry[1] timeIntervalSinceNow] < age;
}
- (NSURL *)finalURL:(NSString *)source {
    return [self fresh:source age:kResolveTTL] ? self.resolved[source][0] : nil;
}
- (void)forget:(NSString *)source { [self.resolved removeObjectForKey:source]; }
- (void)resolve:(NSArray *)urls {
    for (id u in urls) {
        if (![u isKindOfClass:NSString.class] || [self.inflight containsObject:u] || [self fresh:u age:kResolveTTL * 0.75]) continue;
        NSURL *url = [NSURL URLWithString:u];
        if (![@[@"http", @"https"] containsObject:url.scheme.lowercaseString ?: @""]) continue;
        [self.inflight addObject:u];
        NSURLSessionDataTask *task = [self.session dataTaskWithURL:url];
        task.taskDescription = u;
        [task resume];
    }
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveResponse:(NSURLResponse *)response completionHandler:(void (^)(NSURLSessionResponseDisposition))completionHandler {
    completionHandler(NSURLSessionResponseCancel);
    NSInteger code = [response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)response).statusCode : 0;
    NSString *source = task.taskDescription;
    [self.inflight removeObject:source];
    if (source && code >= 200 && code < 300 && response.URL) self.resolved[source] = @[response.URL, NSDate.date];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    if (task.taskDescription) [self.inflight removeObject:task.taskDescription];
}
@end

// Tuning static: what an analog set plays between stations, generated while a
// stream connects (a queue item with "tuning") and faded out under its first
// audio, so a 1-3s connect sounds like turning the dial instead of dead air.
// Band-limited hiss with a slow fade wobble, crackle and a faint wandering
// heterodyne whistle. Runs on the render thread; only `target` crosses.
typedef struct {
    _Atomic float target;
    float gain, lpA, lpB, crackle;
    uint32_t rng;
    double t, phase;
} BerrryStatic;
static const double kStaticRate = 44100;
static void berrry_static_render(BerrryStatic *n, float *out, AVAudioFrameCount frames) {
    float target = atomic_load_explicit(&n->target, memory_order_relaxed);
    const float aA = 1 - expf(-2 * M_PI * 3000 / kStaticRate), aB = 1 - expf(-2 * M_PI * 180 / kStaticRate);
    for (AVAudioFrameCount i = 0; i < frames; i++) {
        n->rng = n->rng * 1664525u + 1013904223u;
        float w = (int32_t)n->rng / 2147483648.0f;
        n->lpA += aA * (w - n->lpA);
        n->lpB += aB * (w - n->lpB);
        float hiss = (n->lpA - n->lpB) * 2.2f;
        float wobble = 0.65f + 0.35f * sinf(2 * M_PI * 0.7 * n->t) * sinf(2 * M_PI * 0.23 * n->t);
        if ((n->rng >> 8) % 20000 == 0) n->crackle = 0.8f;
        n->crackle *= 0.993f;
        double f = 1000 + 450 * sin(2 * M_PI * 0.31 * n->t);
        n->phase += 2 * M_PI * f / kStaticRate;
        if (n->phase > 2 * M_PI) n->phase -= 2 * M_PI;
        float v = hiss * wobble + n->crackle * w + 0.05f * (float)sin(n->phase);
        n->gain += (target - n->gain) * 0.0007f;
        v *= n->gain;
        out[i] = v > 1 ? 1 : (v < -1 ? -1 : v);
        n->t += 1 / kStaticRate;
        if (n->t > 1000) n->t -= 1000;
    }
}

@interface BerrryAudioPlayer ()
@property(nonatomic,strong) AVPlayer *player;
@property(nonatomic,strong) id clock;
@property(nonatomic,strong) id endedObserver;
@property(nonatomic,strong) id interruptionObserver;
@property(nonatomic,strong) id routeObserver;
@property(nonatomic) NSInteger generation;
@property(nonatomic,copy) NSArray<NSDictionary *> *tracks;
@property(nonatomic) NSUInteger trackIndex;
@property(nonatomic) float volume;
@property(nonatomic) NSUInteger transitions;
@property(nonatomic,strong) NSMutableArray<NSArray *> *remoteTargets;
@property(nonatomic) BOOL ownsSystemControls;
@property(nonatomic,copy) NSString *sourceTitle;
#if DEBUG
@property(nonatomic) NSTimeInterval probeStart;
@property(nonatomic) NSUInteger probeStartTransitions;
#endif
@property(nonatomic) BOOL ended;
@property(nonatomic) BOOL wantsPlayback;
@property(nonatomic) BOOL interrupted;
@property(nonatomic) BOOL resumeAfterInterruption;
@property(nonatomic) NSInteger interruptedGeneration;
@property(nonatomic,copy) NSString *failure;
@property(nonatomic,strong) BerrryStreamResolver *resolver;
@property(nonatomic,copy) NSString *resolvedFrom;
@property(nonatomic,strong) AVPlayerItem *observedItem;
@property(nonatomic,strong) AVAudioEngine *staticEngine;
@property(nonatomic) NSInteger staticGeneration;
@property(nonatomic,strong) id firstAudio;
@end

static __weak BerrryAudioPlayer *nowPlayingOwner;

// How a new source starts. AVPlayer's default play() holds off until its
// likely-to-keep-up heuristic is satisfied, which on a live radio stream is
// seconds of buffer. 0 = play() (the old behaviour, kept for A/B timing),
// 1 = playImmediatelyAtRate: (start on the first decodable data; a later
// stall still waits and resumes on its own), 2 = automaticallyWaits off.
static NSInteger audioStartMode = 1;
#if DEBUG
@implementation BerrryAudioPlayer (StartModeTesting)
+ (void)setStartModeForTesting:(NSInteger)mode { audioStartMode = mode; }
@end
#endif

@implementation BerrryAudioPlayer {
    BerrryStatic *_noise;
}
- (instancetype)init {
    if ((self = [super init])) {
        _volume = 1;
        __weak BerrryAudioPlayer *owner = self;
        _interruptionObserver = [NSNotificationCenter.defaultCenter addObserverForName:AVAudioSessionInterruptionNotification object:AVAudioSession.sharedInstance queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
            NSNumber *type = note.userInfo[AVAudioSessionInterruptionTypeKey];
            if (!type) return;
            if (type.unsignedIntegerValue == AVAudioSessionInterruptionTypeBegan) {
                if (!owner.interrupted) {
                    owner.resumeAfterInterruption = owner.wantsPlayback;
                    owner.interruptedGeneration = owner.generation;
                }
                owner.interrupted = YES;
                owner.wantsPlayback = NO;
                [owner.player pause];
            } else if (type.unsignedIntegerValue == AVAudioSessionInterruptionTypeEnded) {
                BOOL resume = owner.interrupted && owner.resumeAfterInterruption &&
                    owner.interruptedGeneration == owner.generation &&
                    ([note.userInfo[AVAudioSessionInterruptionOptionKey] unsignedIntegerValue] & AVAudioSessionInterruptionOptionShouldResume);
                owner.interrupted = NO; owner.resumeAfterInterruption = NO;
                if (resume) [owner perform:@"resume" arguments:@[]];
            }
            [owner updateNowPlaying];
            berrry_native_changed();
        }];
        _routeObserver = [NSNotificationCenter.defaultCenter addObserverForName:AVAudioSessionRouteChangeNotification object:AVAudioSession.sharedInstance queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
            if ([note.userInfo[AVAudioSessionRouteChangeReasonKey] unsignedIntegerValue] == AVAudioSessionRouteChangeReasonOldDeviceUnavailable)
                [owner perform:@"pause" arguments:@[]];
        }];
    }
    return self;
}
- (void)clear {
    [self unobserve];
    self.resolvedFrom = nil;
    [self.player pause];
    if (self.clock) [self.player removeTimeObserver:self.clock];
    if (self.endedObserver) [NSNotificationCenter.defaultCenter removeObserver:self.endedObserver];
    // AVPlayer can outlive this property through autorelease/AVFoundation work.
    // Cancel pending work and detach now; platform HTTP probe cleanup may lag.
    [self.player.currentItem cancelPendingSeeks];
    [self.player.currentItem.asset cancelLoading];
    [self.player replaceCurrentItemWithPlayerItem:nil];
    self.clock = nil; self.endedObserver = nil; self.player = nil;
    self.wantsPlayback = NO; self.ended = NO;
    self.resumeAfterInterruption = NO;
}
- (void)dealloc {
    [self releaseSystemControls];
    [self clear];
    [_resolver invalidate];
    [_staticEngine stop];
    free(_noise);
    if (_interruptionObserver) [NSNotificationCenter.defaultCenter removeObserver:_interruptionObserver];
    if (_routeObserver) [NSNotificationCenter.defaultCenter removeObserver:_routeObserver];
}
- (void)releaseSystemControls {
    for (NSArray *entry in self.remoteTargets) [entry[0] removeTarget:entry[1]];
    if (self.ownsSystemControls) {
        for (NSArray *entry in self.remoteTargets) [(MPRemoteCommand *)entry[0] setEnabled:NO];
        MPNowPlayingInfoCenter.defaultCenter.nowPlayingInfo = nil;
        nowPlayingOwner = nil;
        self.ownsSystemControls = NO;
    }
    self.remoteTargets = nil;
}
- (void)addRemoteCommand:(MPRemoteCommand *)command operation:(NSString *)operation {
    __weak BerrryAudioPlayer *weakOwner = self;
    id target = [command addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        __block BOOL accepted = NO;
        void (^execute)(void) = ^{
            BerrryAudioPlayer *owner = weakOwner;
            if (!owner || nowPlayingOwner != owner) return;
            NSString *action = operation;
            NSArray *arguments = @[];
            if ([action isEqual:@"toggle"]) action = owner.wantsPlayback ? @"pause" : @"resume";
            if ([action isEqual:@"seek"]) {
                if (![event isKindOfClass:MPChangePlaybackPositionCommandEvent.class]) return;
                arguments = @[@(((MPChangePlaybackPositionCommandEvent *)event).positionTime * 1000)];
            }
            accepted = [[owner perform:action arguments:arguments] boolValue];
        };
        if (NSThread.isMainThread) execute(); else dispatch_sync(dispatch_get_main_queue(), execute);
        return accepted ? MPRemoteCommandHandlerStatusSuccess : MPRemoteCommandHandlerStatusCommandFailed;
    }];
    [self.remoteTargets addObject:@[command, target]];
}
- (void)acquireSystemControls {
    if (nowPlayingOwner == self) return;
    [nowPlayingOwner releaseSystemControls];
    nowPlayingOwner = self; self.ownsSystemControls = YES;
    self.remoteTargets = [NSMutableArray array];
    MPRemoteCommandCenter *center = MPRemoteCommandCenter.sharedCommandCenter;
    [self addRemoteCommand:center.playCommand operation:@"resume"];
    [self addRemoteCommand:center.pauseCommand operation:@"pause"];
    [self addRemoteCommand:center.togglePlayPauseCommand operation:@"toggle"];
    [self addRemoteCommand:center.stopCommand operation:@"stop"];
    [self addRemoteCommand:center.nextTrackCommand operation:@"next"];
    [self addRemoteCommand:center.previousTrackCommand operation:@"previous"];
    [self addRemoteCommand:center.changePlaybackPositionCommand operation:@"seek"];
}
- (void)updateNowPlaying {
    if (nowPlayingOwner != self) return;
    NSDictionary *status = self.status;
    NSDictionary *track = self.tracks.count ? self.tracks[self.trackIndex] : nil;
    BOOL live = [track[@"stream"] boolValue];
    NSMutableDictionary *info = [@{
        MPMediaItemPropertyTitle:track[@"name"] ?: self.sourceTitle ?: @"Audio",
        MPNowPlayingInfoPropertyElapsedPlaybackTime:@([status[@"position"] doubleValue] / 1000),
        MPNowPlayingInfoPropertyPlaybackRate:@(self.player.timeControlStatus == AVPlayerTimeControlStatusPlaying ? self.player.rate : 0),
        MPNowPlayingInfoPropertyDefaultPlaybackRate:@1,
        MPNowPlayingInfoPropertyIsLiveStream:@(live)
    } mutableCopy];
    if ([status[@"duration"] doubleValue] > 0) info[MPMediaItemPropertyPlaybackDuration] = @([status[@"duration"] doubleValue] / 1000);
    if (self.tracks.count) {
        info[MPNowPlayingInfoPropertyPlaybackQueueIndex] = @(self.trackIndex);
        info[MPNowPlayingInfoPropertyPlaybackQueueCount] = @(self.tracks.count);
    }
    MPNowPlayingInfoCenter.defaultCenter.nowPlayingInfo = info;
    MPRemoteCommandCenter *center = MPRemoteCommandCenter.sharedCommandCenter;
    center.playCommand.enabled = center.pauseCommand.enabled = center.togglePlayPauseCommand.enabled = center.stopCommand.enabled = self.player != nil;
    center.nextTrackCommand.enabled = center.previousTrackCommand.enabled = self.tracks.count > 1;
    center.changePlaybackPositionCommand.enabled = !live && [status[@"duration"] doubleValue] > 0;
}
#if DEBUG
- (void)recordBackgroundProbe {
    NSDictionary *environment = NSProcessInfo.processInfo.environment;
    NSString *run = environment[@"BERRRY_TEST_RUN"];
    if (![environment[@"BERRRY_AUDIO_FIXTURE"] isEqual:@"1"] || !run || ![[NSUUID alloc] initWithUUIDString:run] || UIApplication.sharedApplication.applicationState != UIApplicationStateBackground) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (!self.probeStart) { self.probeStart = now; self.probeStartTransitions = self.transitions; }
    NSMutableDictionary *probe = [self.status mutableCopy];
    probe[@"backgroundSeconds"] = @(now - self.probeStart);
    probe[@"backgroundTransitions"] = @(self.transitions - self.probeStartTransitions);
    probe[@"applicationState"] = @"background";
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSString *path = [documents stringByAppendingPathComponent:[NSString stringWithFormat:@"TestRuns/%@/audio-background.json", run]];
    [[NSJSONSerialization dataWithJSONObject:probe options:0 error:nil] writeToFile:path atomically:YES];
}
#endif
- (void)prewarm:(NSArray *)urls {
    if (!self.resolver) self.resolver = [BerrryStreamResolver new];
    [self.resolver resolve:urls];
}
static void *kPlayerContext = &kPlayerContext;
- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    if (context != kPlayerContext) { [super observeValueForKeyPath:keyPath ofObject:object change:change context:context]; return; }
    if (object == self.observedItem && self.observedItem.status == AVPlayerItemStatusFailed && self.resolvedFrom) {
        // The resolved URL went stale (expired token, moved CDN): forget it
        // and tune the original once.
        NSString *source = self.resolvedFrom;
        BOOL playing = self.wantsPlayback;
        [self.resolver forget:source];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.resolvedFrom == source && self.observedItem.status == AVPlayerItemStatusFailed) [self startSource:source playing:playing];
        });
        return;
    }
    if (object == self.observedItem && self.observedItem.status == AVPlayerItemStatusFailed) [self stopStatic];
}
- (void)unobserve {
    if (!self.observedItem) return;
    [self.observedItem removeObserver:self forKeyPath:@"status" context:kPlayerContext];
    self.observedItem = nil;
    if (self.firstAudio) [self.player removeTimeObserver:self.firstAudio];
    self.firstAudio = nil;
}
- (void)startStatic {
    if (!_noise) { _noise = calloc(1, sizeof(BerrryStatic)); _noise->rng = 0x9e3779b9u; }
    atomic_store(&_noise->target, 0.3f * self.volume);
    NSInteger generation = ++self.staticGeneration;
    if (!self.staticEngine) {
        AVAudioEngine *engine = [AVAudioEngine new];
        AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:kStaticRate channels:1];
        BerrryStatic *noise = _noise;
        AVAudioSourceNode *source = [[AVAudioSourceNode alloc] initWithFormat:format renderBlock:^OSStatus(BOOL *silence, const AudioTimeStamp *time, AVAudioFrameCount frames, AudioBufferList *buffers) {
            berrry_static_render(noise, buffers->mBuffers[0].mData, frames);
            return noErr;
        }];
        [engine attachNode:source];
        [engine connect:source to:engine.mainMixerNode format:format];
        self.staticEngine = engine;
    }
    if (!self.staticEngine.isRunning && ![self.staticEngine startAndReturnError:nil]) return;
    // A stream that never starts stops sounding like a tuning dial: give up
    // after the player's own stuck-stream timeout would have.
    __weak BerrryAudioPlayer *owner = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 20 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (owner.staticGeneration == generation) [owner stopStatic];
    });
}
- (void)stopStatic {
    if (!_noise || !self.staticEngine.isRunning) return;
    if (atomic_load(&_noise->target) == 0) return;
    atomic_store(&_noise->target, 0);
    NSInteger generation = ++self.staticGeneration;
    __weak BerrryAudioPlayer *owner = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.4 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        if (owner.staticGeneration == generation) [owner.staticEngine pause];
    });
}
- (BOOL)startSource:(NSString *)source playing:(BOOL)playing {
    [self clear]; self.failure = nil;
    NSURL *url = source.isAbsolutePath ? [NSURL fileURLWithPath:source] : [NSURL URLWithString:source];
    if (!url || ![@[@"file", @"http", @"https"] containsObject:url.scheme.lowercaseString]) {
        self.failure = @"Unsupported audio source"; return NO;
    }
    NSError *error = nil;
    AVAudioSession *session = AVAudioSession.sharedInstance;
    if (![session setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeDefault options:0 error:&error] || (playing && ![session setActive:YES error:&error])) {
        self.failure = error.localizedDescription ?: @"Audio output unavailable"; return NO;
    }
    NSURL *resolved = [self.resolver finalURL:source];
    self.resolvedFrom = resolved && ![resolved isEqual:url] ? source : nil;
    self.player = [AVPlayer playerWithURL:self.resolvedFrom ? resolved : url];
    self.observedItem = self.player.currentItem;
    [self.observedItem addObserver:self forKeyPath:@"status" options:0 context:kPlayerContext];
    self.player.volume = self.volume;
    self.wantsPlayback = playing;
    self.sourceTitle = url.lastPathComponent.length ? url.lastPathComponent : @"Audio";
    [self acquireSystemControls];
    __weak BerrryAudioPlayer *owner = self;
    self.clock = [self.player addPeriodicTimeObserverForInterval:CMTimeMake(1, 4) queue:dispatch_get_main_queue() usingBlock:^(CMTime time) {
        if (owner) berrry_native_changed();
        [owner updateNowPlaying];
#if DEBUG
        [owner recordBackgroundProbe];
#endif
    }];
    self.endedObserver = [NSNotificationCenter.defaultCenter addObserverForName:AVPlayerItemDidPlayToEndTimeNotification object:self.player.currentItem queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
        if (note.object != owner.player.currentItem) return;
        if (owner.wantsPlayback && owner.tracks.count && ![owner.tracks[owner.trackIndex][@"stream"] boolValue]) {
            owner.trackIndex = (owner.trackIndex + 1) % owner.tracks.count;
            owner.transitions++;
            [owner startSource:owner.tracks[owner.trackIndex][@"path"] playing:YES];
        } else { owner.ended = YES; owner.wantsPlayback = NO; }
        [owner updateNowPlaying];
        berrry_native_changed();
    }];
    if (audioStartMode == 2) self.player.automaticallyWaitsToMinimizeStalling = NO;
    NSDictionary *track = self.tracks.count ? self.tracks[self.trackIndex] : nil;
    if (playing && [track[@"tuning"] boolValue]) {
        [self startStatic];
        // First audio = the position moves (timeControlStatus reports
        // Playing as soon as playImmediatelyAtRate: is called). The static
        // fades under it.
        __weak BerrryAudioPlayer *weakOwner = self;
        AVPlayer *player = self.player;
        self.firstAudio = [player addPeriodicTimeObserverForInterval:CMTimeMake(1, 20) queue:dispatch_get_main_queue() usingBlock:^(CMTime time) {
            BerrryAudioPlayer *owner = weakOwner;
            if (!owner || owner.player != player || CMTimeGetSeconds(time) <= 0 || !owner.firstAudio) return;
            [owner stopStatic];
            [player removeTimeObserver:owner.firstAudio];
            owner.firstAudio = nil;
        }];
    }
    if (playing) {
        if (audioStartMode == 1) [self.player playImmediatelyAtRate:1.0];
        else [self.player play];
    }
    [self updateNowPlaying];
    return YES;
}
- (NSDictionary *)status {
    AVPlayerItem *item = self.player.currentItem;
    double position = CMTimeGetSeconds(self.player.currentTime) * 1000;
    double duration = CMTimeGetSeconds(item.duration) * 1000;
    NSString *error = self.failure ?: item.error.localizedDescription ?: self.player.error.localizedDescription;
    BOOL failed = error.length || item.status == AVPlayerItemStatusFailed;
    return @{@"handle": (self.player || self.tracks.count) ? @(self.generation) : @0,
             @"queueOwned": @(self.tracks.count > 0), @"index": @(self.trackIndex), @"volume": @(self.volume),
             @"transitions": @(self.transitions),
             @"playing": @(self.wantsPlayback && !failed && !self.ended),
             @"buffering": @(self.wantsPlayback && !failed && !self.ended && self.player.timeControlStatus == AVPlayerTimeControlStatusWaitingToPlayAtSpecifiedRate),
             @"position": @(isfinite(position) && position > 0 ? position : 0),
             @"duration": @(isfinite(duration) && duration > 0 ? duration : 0),
             @"tuning": @(_noise && self.staticEngine.isRunning && atomic_load(&_noise->target) > 0),
             @"ended": @(self.ended), @"error": error ?: (failed ? @"Playback failed" : (id)NSNull.null)};
}
- (id)perform:(NSString *)operation arguments:(NSArray *)arguments {
    if ([@[@"play", @"queue", @"resume"] containsObject:operation])
        [NSNotificationCenter.defaultCenter postNotificationName:@"BerrryAudioPlaybackWillStart" object:self];
    if ([operation isEqual:@"status"]) return self.status;
    if ([operation isEqual:@"prewarm"]) {
        [self prewarm:arguments.count && [arguments[0] isKindOfClass:NSArray.class] ? arguments[0] : @[]];
        return @YES;
    }
    if ([operation isEqual:@"stop"]) {
        [self stopStatic];
        [self releaseSystemControls];
        [self clear]; self.tracks = nil; self.failure = nil;
        [AVAudioSession.sharedInstance setActive:NO withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation error:nil];
        berrry_native_changed(); return @YES;
    }
    if ([operation isEqual:@"play"] || [operation isEqual:@"queue"]) {
        [self releaseSystemControls];
        [self clear]; self.tracks = nil; self.failure = nil;
        self.generation++;
        self.transitions = 0;
#if DEBUG
        self.probeStart = 0;
#endif
        NSString *source;
        if ([operation isEqual:@"queue"]) {
            NSArray *items = arguments.count && [arguments[0] isKindOfClass:NSArray.class] ? arguments[0] : nil;
            NSNumber *index = arguments.count > 1 && [arguments[1] isKindOfClass:NSNumber.class] ? arguments[1] : nil;
            if (!items.count || !index || !isfinite(index.doubleValue) || index.doubleValue != index.integerValue || index.integerValue < 0 || (NSUInteger)index.integerValue >= items.count) {
                self.failure = @"Invalid audio queue"; return @0;
            }
            NSMutableArray *tracks = [NSMutableArray array];
            for (id item in items) {
                if (![item isKindOfClass:NSDictionary.class] || ![item[@"path"] isKindOfClass:NSString.class] || ![item[@"path"] length]) {
                    self.failure = @"Invalid audio track"; return @0;
                }
                NSString *name = [item[@"name"] isKindOfClass:NSString.class] && [item[@"name"] length] ? item[@"name"] : [item[@"path"] lastPathComponent];
                [tracks addObject:@{@"path":[item[@"path"] copy], @"name":name ?: @"Audio", @"stream":@([item[@"stream"] respondsToSelector:@selector(boolValue)] && [item[@"stream"] boolValue]),
                                    @"tuning":@([item[@"tuning"] respondsToSelector:@selector(boolValue)] && [item[@"tuning"] boolValue])}];
            }
            self.tracks = tracks; self.trackIndex = index.unsignedIntegerValue;
            source = self.tracks[self.trackIndex][@"path"];
        } else source = arguments.count && [arguments[0] isKindOfClass:NSString.class] ? arguments[0] : @"";
        if (![self startSource:source playing:YES]) { self.tracks = nil; return @0; }
        return @(self.generation);
    }
    if ([operation isEqual:@"next"] || [operation isEqual:@"previous"]) {
        if (!self.tracks.count) return @NO;
        BOOL playing = self.wantsPlayback;
        self.trackIndex = (self.trackIndex + ([operation isEqual:@"next"] ? 1 : self.tracks.count - 1)) % self.tracks.count;
        BOOL result = [self startSource:self.tracks[self.trackIndex][@"path"] playing:playing];
        [self updateNowPlaying]; berrry_native_changed(); return @(result);
    }
    if (!self.player) return @NO;
    if ([operation isEqual:@"pause"]) {
        self.resumeAfterInterruption = NO;
        self.wantsPlayback = NO; [self.player pause];
        [self stopStatic];
    }
    else if ([operation isEqual:@"resume"]) {
        if (self.interrupted) {
            self.resumeAfterInterruption = YES;
            self.interruptedGeneration = self.generation;
            return @YES;
        }
        NSError *error = nil;
        if (![AVAudioSession.sharedInstance setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeDefault options:0 error:&error] ||
            ![AVAudioSession.sharedInstance setActive:YES error:&error]) {
            self.failure = error.localizedDescription ?: @"Audio output unavailable";
            self.wantsPlayback = NO; berrry_native_changed(); return @NO;
        }
        self.failure = nil;
        if (self.ended) [self.player seekToTime:kCMTimeZero];
        self.ended = NO; self.wantsPlayback = YES; [self.player play];
    } else if ([operation isEqual:@"seek"] || [operation isEqual:@"volume"]) {
        if (!arguments.count || ![arguments[0] isKindOfClass:NSNumber.class]) return @NO;
        double value = [arguments[0] doubleValue];
        if (!isfinite(value)) return @NO;
        if ([operation isEqual:@"volume"]) {
            self.volume = fmax(0, fmin(1, value)); self.player.volume = self.volume;
            if (_noise && atomic_load(&_noise->target) > 0) atomic_store(&_noise->target, 0.3f * self.volume);
        }
        else {
            self.ended = NO;
            [self.player seekToTime:CMTimeMakeWithSeconds(fmax(0, value) / 1000, 1000) toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
        }
    } else return @NO;
    [self updateNowPlaying];
    berrry_native_changed(); return @YES;
}
@end
