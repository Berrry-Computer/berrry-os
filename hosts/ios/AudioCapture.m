#import "AudioCapture.h"
#import "Runtime.h"
#import <AVFoundation/AVFoundation.h>
#import <UIKit/UIKit.h>

@interface BerrryAudioCapture () <AVAudioRecorderDelegate> {
    float _samples[8192];
    NSUInteger _sampleCount;
    double _sampleRate;
    NSUInteger _sampleGeneration;
}
@property(nonatomic,copy) NSString *directory, *state, *failure, *path;
@property(nonatomic,strong) AVAudioEngine *engine;
@property(nonatomic,strong) AVAudioRecorder *recorder;
@property(nonatomic) NSUInteger generation;
@property(nonatomic) BOOL ownsSession;
@property(nonatomic,strong) NSMutableArray *observers;
@end

@implementation BerrryAudioCapture
- (instancetype)initWithDirectory:(NSString *)directory {
    if ((self = [super init])) {
        _directory = [directory copy]; _state = @"idle"; _observers = [NSMutableArray new];
        __weak typeof(self) weak = self;
        for (NSString *name in @[UIApplicationDidEnterBackgroundNotification, AVAudioSessionInterruptionNotification,
                                  AVAudioSessionMediaServicesWereResetNotification, AVAudioEngineConfigurationChangeNotification, @"BerrryAudioPlaybackWillStart"]) {
            [_observers addObject:[NSNotificationCenter.defaultCenter addObserverForName:name object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
                typeof(self) owner = weak;
                if (!owner || [owner.state isEqual:@"idle"] || [owner.state isEqual:@"error"]) return;
                if ([note.name isEqual:AVAudioSessionInterruptionNotification] &&
                    [note.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue] != AVAudioSessionInterruptionTypeBegan) return;
                if ([note.name isEqual:AVAudioEngineConfigurationChangeNotification] && note.object != owner.engine) return;
                [owner stop]; owner.state = @"error"; owner.failure = @"Microphone stopped. Tap to restart.";
                berrry_native_changed();
            }]];
        }
    }
    return self;
}
- (void)dealloc {
    for (id observer in _observers) [NSNotificationCenter.defaultCenter removeObserver:observer];
    [_engine stop]; [_recorder stop];
    if (_ownsSession) [AVAudioSession.sharedInstance setActive:NO withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation error:nil];
}
- (void)stop {
    self.generation++;
    @synchronized (self) { _sampleGeneration = self.generation; _sampleCount = 0; }
    [self.engine stop];
    if (self.engine) [self.engine.inputNode removeTapOnBus:0];
    self.engine = nil;
    AVAudioRecorder *recorder = self.recorder; self.recorder = nil; [recorder stop];
    if (self.ownsSession) {
        [AVAudioSession.sharedInstance setActive:NO withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation error:nil];
        self.ownsSession = NO;
    }
    @synchronized (self) { _sampleCount = 0; }
    self.state = @"idle";
}
- (void)fail:(NSString *)message {
    [self stop]; self.state = @"error"; self.failure = message ?: @"Microphone unavailable";
    berrry_native_changed();
}
- (void)acceptBuffer:(AVAudioPCMBuffer *)buffer generation:(NSUInteger)generation {
    if (!buffer.floatChannelData || !buffer.format.channelCount) return;
    NSUInteger count = MIN((NSUInteger)buffer.frameLength, 8192);
    @synchronized (self) {
        if (generation != _sampleGeneration) return;
        if (_sampleRate != buffer.format.sampleRate) _sampleCount = 0;
        NSUInteger keep = MIN(_sampleCount, 8192 - count);
        memmove(_samples, _samples + _sampleCount - keep, keep * sizeof(float));
        memcpy(_samples + keep, buffer.floatChannelData[0] + buffer.frameLength - count, count * sizeof(float));
        _sampleCount = keep + count; _sampleRate = buffer.format.sampleRate;
    }
}
- (void)begin:(BOOL)record {
    NSError *error = nil;
    AVAudioSession *session = AVAudioSession.sharedInstance;
    if (![session setCategory:AVAudioSessionCategoryRecord mode:AVAudioSessionModeMeasurement options:0 error:&error] ||
        ![session setActive:YES error:&error]) { [self fail:error.localizedDescription]; return; }
    self.ownsSession = YES;
    if (record) {
        if (![NSFileManager.defaultManager createDirectoryAtPath:self.directory withIntermediateDirectories:YES attributes:nil error:&error]) {
            [self fail:error.localizedDescription]; return;
        }
        self.path = [self.directory stringByAppendingPathComponent:[NSString stringWithFormat:@"rec_%@_%@.m4a", @((long long)(NSDate.date.timeIntervalSince1970 * 1000)), NSUUID.UUID.UUIDString]];
        self.recorder = [[AVAudioRecorder alloc] initWithURL:[NSURL fileURLWithPath:self.path] settings:@{
            AVFormatIDKey: @(kAudioFormatMPEG4AAC), AVSampleRateKey: @44100, AVNumberOfChannelsKey: @1, AVEncoderBitRateKey: @128000
        } error:&error];
        self.recorder.delegate = self;
        if (!self.recorder || ![self.recorder record]) { [self fail:error.localizedDescription ?: @"Could not start recording"]; return; }
    } else {
        self.engine = [AVAudioEngine new];
        AVAudioInputNode *input = self.engine.inputNode;
        AVAudioFormat *format = [input outputFormatForBus:0];
        if (!format.channelCount || format.sampleRate <= 0) { self.engine = nil; [self fail:@"No microphone input available"]; return; }
        __weak typeof(self) weak = self;
        NSUInteger generation = self.generation;
        [input installTapOnBus:0 bufferSize:2048 format:format block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) { [weak acceptBuffer:buffer generation:generation]; }];
        if (![self.engine startAndReturnError:&error]) { [self fail:error.localizedDescription]; return; }
    }
    self.state = record ? @"recording" : @"listening";
    berrry_native_changed();
}
- (void)requestPermission:(void (^)(BOOL))completion {
    [AVAudioSession.sharedInstance requestRecordPermission:completion];
}
- (void)start:(BOOL)record {
    if ([self.state isEqual:@"requesting"] || [self.state isEqual:@"recording"] || [self.state isEqual:@"listening"]) return;
    [self stop]; self.failure = nil; self.path = nil; self.state = @"requesting";
    NSUInteger generation = self.generation;
    __weak typeof(self) weak = self;
    [self requestPermission:^(BOOL granted) {
        dispatch_async(dispatch_get_main_queue(), ^{
            typeof(self) owner = weak;
            if (!owner || owner.generation != generation) return;
            if (UIApplication.sharedApplication.applicationState == UIApplicationStateBackground) { [owner stop]; return; }
            if (!granted) [owner fail:@"Microphone permission denied. Enable it in Settings."];
            else [owner begin:record];
        });
    }];
}
- (void)audioRecorderEncodeErrorDidOccur:(AVAudioRecorder *)recorder error:(NSError *)error {
    if (recorder == self.recorder) [self fail:error.localizedDescription];
}
- (void)audioRecorderDidFinishRecording:(AVAudioRecorder *)recorder successfully:(BOOL)flag {
    if (recorder == self.recorder && [self.state isEqual:@"recording"]) {
        if (flag) [self stop]; else [self fail:@"Recording failed"];
        berrry_native_changed();
    }
}
- (id)perform:(NSString *)operation arguments:(NSArray *)arguments {
    if ([operation isEqual:@"start"]) [self start:[arguments.firstObject isEqual:@"record"]];
    if ([operation isEqual:@"stop"]) [self stop];
    if ([operation isEqual:@"files"]) {
        NSMutableArray *files = [NSMutableArray new];
        for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:self.directory error:nil]) {
            if (![name.pathExtension.lowercaseString isEqual:@"m4a"]) continue;
            NSString *path = [self.directory stringByAppendingPathComponent:name];
            NSDictionary *attrs = [NSFileManager.defaultManager attributesOfItemAtPath:path error:nil];
            if (![attrs[NSFileType] isEqual:NSFileTypeRegular]) continue;
            [files addObject:@{@"name":name, @"path":path, @"size":attrs[NSFileSize] ?: @0}];
        }
        return [files sortedArrayUsingDescriptors:@[[NSSortDescriptor sortDescriptorWithKey:@"name" ascending:NO]]];
    }
    NSMutableDictionary *result = [@{@"state": self.state, @"error":self.failure ?: @"", @"path":self.path ?: @"",
                                     @"elapsed":@(self.recorder.currentTime * 1000)} mutableCopy];
    if ([operation isEqual:@"samples"]) {
        // Keep allocation/JSON boxing off the lock used by the audio callback.
        float snapshot[8192];
        NSUInteger count;
        double rate;
        @synchronized (self) {
            count = _sampleCount; rate = _sampleRate;
            memcpy(snapshot, _samples, count * sizeof(float));
            _sampleCount = 0;
        }
        NSMutableArray *values = [NSMutableArray arrayWithCapacity:count];
        for (NSUInteger i = 0; i < count; i++) [values addObject:@(snapshot[i])];
        result[@"sampleRate"] = @(rate);
        result[@"samples"] = values;
    }
    return result;
}
@end
