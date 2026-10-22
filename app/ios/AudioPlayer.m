#import "AudioPlayer.h"
#import "Runtime.h"
#import <AVFoundation/AVFoundation.h>
#import <MediaPlayer/MediaPlayer.h>
#import <math.h>
#if DEBUG
#import <UIKit/UIKit.h>
#endif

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
@property(nonatomic,strong) NSMutableDictionary<NSString *, AVPlayer *> *warm;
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

@implementation BerrryAudioPlayer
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
// Streams the user is one tap away from (the radio's next/prev and page).
// Each gets a paused AVPlayer: attaching the item makes AVFoundation open the
// connection, read the format and buffer ahead, so play() on it starts from
// buffered audio instead of a cold connect. Capped, and replaced wholesale on
// every call; a used one is moved into self.player.
static const NSUInteger kWarmMax = 3;
- (void)prewarm:(NSArray *)urls {
    if (!self.warm) self.warm = [NSMutableDictionary dictionary];
    NSMutableArray<NSString *> *wanted = [NSMutableArray array];
    for (id u in urls) {
        if (wanted.count >= kWarmMax) break;
        if (![u isKindOfClass:NSString.class]) continue;
        NSURL *url = [NSURL URLWithString:u];
        if (![@[@"http", @"https"] containsObject:url.scheme.lowercaseString ?: @""]) continue;
        if (![wanted containsObject:u]) [wanted addObject:u];
    }
    for (NSString *key in self.warm.allKeys) {
        AVPlayer *p = self.warm[key];
        if ([wanted containsObject:key] && p.currentItem.status != AVPlayerItemStatusFailed) continue;
        [p.currentItem.asset cancelLoading];
        [p replaceCurrentItemWithPlayerItem:nil];
        [self.warm removeObjectForKey:key];
    }
    for (NSString *u in wanted) {
        if (self.warm[u]) continue;
        AVPlayer *p = [AVPlayer playerWithURL:[NSURL URLWithString:u]];
        p.currentItem.preferredForwardBufferDuration = 4;
        self.warm[u] = p;
    }
}
- (AVPlayer *)takeWarm:(NSString *)source {
    AVPlayer *p = self.warm[source];
    if (!p) return nil;
    [self.warm removeObjectForKey:source];
    if (p.currentItem.status == AVPlayerItemStatusFailed) return nil;
    p.currentItem.preferredForwardBufferDuration = 0;   // back to automatic
    return p;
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
    self.player = [self takeWarm:source] ?: [AVPlayer playerWithURL:url];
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
                [tracks addObject:@{@"path":[item[@"path"] copy], @"name":name ?: @"Audio", @"stream":@([item[@"stream"] respondsToSelector:@selector(boolValue)] && [item[@"stream"] boolValue])}];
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
        if ([operation isEqual:@"volume"]) { self.volume = fmax(0, fmin(1, value)); self.player.volume = self.volume; }
        else {
            self.ended = NO;
            [self.player seekToTime:CMTimeMakeWithSeconds(fmax(0, value) / 1000, 1000) toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
        }
    } else return @NO;
    [self updateNowPlaying];
    berrry_native_changed(); return @YES;
}
@end
