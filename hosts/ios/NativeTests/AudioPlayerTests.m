#import <XCTest/XCTest.h>
#import "../AudioPlayer.h"
#import <AVFoundation/AVFoundation.h>
#import <MediaPlayer/MediaPlayer.h>
#import <QuartzCore/QuartzCore.h>
#include <arpa/inet.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

@interface AudioHTTPFixture : NSObject
@property(atomic) BOOL stopping;
@property(atomic) NSUInteger requests;
@property(atomic) NSUInteger ranges;
@property(atomic) NSUInteger stalls;
@property(atomic) NSUInteger closedStalls;
@property(nonatomic) unsigned short port;
@property(nonatomic,strong) dispatch_group_t worker;
- (instancetype)initWithAudio:(NSData *)audio;
- (BOOL)stop;
@end
@implementation AudioHTTPFixture
- (instancetype)initWithAudio:(NSData *)audio {
    if (!(self = [super init])) return nil;
    int listener = socket(AF_INET, SOCK_STREAM, 0);
    if (listener < 0) return nil;
    struct sockaddr_in address = {.sin_len=sizeof(address), .sin_family=AF_INET, .sin_addr.s_addr=htonl(INADDR_LOOPBACK)};
    if (bind(listener, (struct sockaddr *)&address, sizeof(address)) || listen(listener, 8)) { close(listener); return nil; }
    socklen_t length = sizeof(address);
    if (getsockname(listener, (struct sockaddr *)&address, &length)) { close(listener); return nil; }
    self.port = ntohs(address.sin_port);
    self.worker = dispatch_group_create();
    dispatch_group_async(self.worker, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        while (!self.stopping) {
            struct pollfd poller = {.fd=listener, .events=POLLIN};
            if (poll(&poller, 1, 50) <= 0) continue;
            int client = accept(listener, NULL, NULL);
            if (client < 0) continue;
            // A pending source must not artificially block a different connection.
            dispatch_group_async(self.worker, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            int yes = 1;
            struct timeval timeout = {.tv_sec=2};
            setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
            setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
            setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
            NSMutableData *request = [NSMutableData data];
            NSString *header = @"";
            while (request.length < 16384 && ![header containsString:@"\r\n\r\n"] && !self.stopping) {
                char buffer[2048]; ssize_t count = recv(client, buffer, sizeof(buffer), 0);
                if (count <= 0) break;
                [request appendBytes:buffer length:(NSUInteger)count];
                header = [[NSString alloc] initWithData:request encoding:NSISOLatin1StringEncoding] ?: @"";
            }
            @synchronized (self) { self.requests++; }
            BOOL stalled = [header hasPrefix:@"GET /stall.wav "];
            BOOL found = stalled || [header hasPrefix:@"GET /audio.wav "] || [header hasPrefix:@"GET /audio.wav?"];
            NSUInteger start = 0, end = audio.length - 1;
            BOOL range = NO;
            for (NSString *line in [header componentsSeparatedByString:@"\r\n"]) {
                if (![line.lowercaseString hasPrefix:@"range: bytes="]) continue;
                NSArray *bounds = [[line substringFromIndex:13] componentsSeparatedByString:@"-"];
                if (bounds.count == 2) {
                    range = YES;
                    start = [bounds[0] integerValue];
                    if ([bounds[1] length]) end = MIN(end, (NSUInteger)[bounds[1] integerValue]);
                    @synchronized (self) { self.ranges++; }
                }
            }
            BOOL valid = found && start <= end && start < audio.length;
            NSData *body = valid ? [audio subdataWithRange:NSMakeRange(start, end - start + 1)] : [NSData data];
            NSString *status = !found ? @"404 Not Found" : !valid ? @"416 Range Not Satisfiable" : range ? @"206 Partial Content" : @"200 OK";
            NSString *contentRange = range && valid ? [NSString stringWithFormat:@"Content-Range: bytes %lu-%lu/%lu\r\n", (unsigned long)start, (unsigned long)end, (unsigned long)audio.length] : @"";
            NSString *response = [NSString stringWithFormat:@"HTTP/1.1 %@\r\nContent-Type: audio/wav\r\nAccept-Ranges: bytes\r\n%@Content-Length: %lu\r\nConnection: close\r\n\r\n", status, contentRange, (unsigned long)body.length];
            NSMutableData *bytes = [[response dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
            // Advertise the real body but withhold it, leaving AVPlayer waiting.
            if (!stalled) [bytes appendData:body];
            NSUInteger sent = 0;
            while (sent < bytes.length && !self.stopping) {
                ssize_t count = send(client, (const char *)bytes.bytes + sent, bytes.length - sent, 0);
                if (count < 0 && errno == EINTR) continue;
                if (count <= 0) break;
                sent += count;
            }
            if (stalled) {
                @synchronized (self) { self.stalls++; }
                char ignored;
                ssize_t result = recv(client, &ignored, 1, 0);
                if (result == 0 || (result < 0 && errno == ECONNRESET)) {
                    @synchronized (self) { self.closedStalls++; }
                }
            }
            close(client);
            });
        }
        close(listener);
    });
    return self;
}
- (BOOL)stop {
    self.stopping = YES;
    return dispatch_group_wait(self.worker, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) == 0;
}
@end

@interface BerrryAudioPlayer (StartModeTesting)
+ (void)setStartModeForTesting:(NSInteger)mode;
@end

@interface AudioPlayerTests : XCTestCase
@end
@implementation AudioPlayerTests
- (void)waitFor:(BOOL (^)(void))condition timeout:(NSTimeInterval)timeout {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
    while (!condition() && deadline.timeIntervalSinceNow > 0)
        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    XCTAssertTrue(condition());
}
- (NSString *)makeWav:(uint32_t)milliseconds {
    uint32_t samples = milliseconds * 8, bytes = samples * 2;
    NSMutableData *wav = [NSMutableData data];
    void (^u32)(uint32_t) = ^(uint32_t n) { n = CFSwapInt32HostToLittle(n); [wav appendBytes:&n length:4]; };
    void (^u16)(uint16_t) = ^(uint16_t n) { n = CFSwapInt16HostToLittle(n); [wav appendBytes:&n length:2]; };
    [wav appendBytes:"RIFF" length:4]; u32(36 + bytes); [wav appendBytes:"WAVEfmt " length:8];
    u32(16); u16(1); u16(1); u32(8000); u32(16000); u16(2); u16(16);
    [wav appendBytes:"data" length:4]; u32(bytes); [wav increaseLengthBy:bytes];
    NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID.UUID.UUIDString stringByAppendingString:@".wav"]];
    XCTAssertTrue([wav writeToFile:path atomically:YES]);
    return path;
}
- (void)testResumeRestoresPlaybackModeAfterMicrophoneUse {
    NSString *path = [self makeWav:5000];
    BerrryAudioPlayer *audio = [BerrryAudioPlayer new];
    AVAudioSession *session = AVAudioSession.sharedInstance;
    @try {
        XCTAssertGreaterThan([[audio perform:@"play" arguments:@[path]] integerValue], 0);
        [audio perform:@"pause" arguments:@[]];
        NSError *error = nil;
        XCTAssertTrue([session setCategory:AVAudioSessionCategoryRecord mode:AVAudioSessionModeMeasurement options:0 error:&error]);
        XCTAssertNil(error);
        XCTAssertTrue([[audio perform:@"resume" arguments:@[]] boolValue]);
        XCTAssertEqualObjects(session.category, AVAudioSessionCategoryPlayback);
        XCTAssertEqualObjects(session.mode, AVAudioSessionModeDefault);
        [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"position"] doubleValue] > 40; } timeout:5];
    } @finally {
        [audio perform:@"stop" arguments:@[]];
        [NSFileManager.defaultManager removeItemAtPath:path error:nil];
    }
}
- (void)testInterruptionResumeRespectsUserAndRouteChanges {
    NSString *path = [self makeWav:5000];
    BerrryAudioPlayer *audio = [BerrryAudioPlayer new];
    void (^begin)(void) = ^{
        [NSNotificationCenter.defaultCenter postNotificationName:AVAudioSessionInterruptionNotification object:AVAudioSession.sharedInstance userInfo:@{AVAudioSessionInterruptionTypeKey:@(AVAudioSessionInterruptionTypeBegan)}];
    };
    void (^end)(BOOL) = ^(BOOL permitted) {
        [NSNotificationCenter.defaultCenter postNotificationName:AVAudioSessionInterruptionNotification object:AVAudioSession.sharedInstance userInfo:@{AVAudioSessionInterruptionTypeKey:@(AVAudioSessionInterruptionTypeEnded), AVAudioSessionInterruptionOptionKey:@(permitted ? AVAudioSessionInterruptionOptionShouldResume : 0)}];
    };
    void (^unplug)(void) = ^{
        [NSNotificationCenter.defaultCenter postNotificationName:AVAudioSessionRouteChangeNotification object:AVAudioSession.sharedInstance userInfo:@{AVAudioSessionRouteChangeReasonKey:@(AVAudioSessionRouteChangeReasonOldDeviceUnavailable)}];
    };
    BOOL (^playing)(void) = ^BOOL { return [[audio perform:@"status" arguments:@[]][@"playing"] boolValue]; };
    XCTAssertGreaterThan([[audio perform:@"play" arguments:@[path]] integerValue], 0);
    [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"position"] doubleValue] > 40; } timeout:5];
    begin(); begin(); // repeated begin must not erase the original playback intent
    XCTAssertFalse(playing());
    double position = [[audio perform:@"status" arguments:@[]][@"position"] doubleValue];
    end(YES);
    XCTAssertTrue(playing());
    [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"position"] doubleValue] > position + 40; } timeout:3];
    begin(); [audio perform:@"pause" arguments:@[]]; end(YES);
    XCTAssertFalse(playing());
    begin(); end(YES); // a track paused before the interruption stays paused
    XCTAssertFalse(playing());
    [audio perform:@"resume" arguments:@[]]; begin(); end(NO);
    XCTAssertFalse(playing());
    [audio perform:@"resume" arguments:@[]]; unplug();
    XCTAssertFalse(playing());
    [audio perform:@"resume" arguments:@[]]; begin(); unplug(); end(YES);
    XCTAssertFalse(playing());
    begin(); [audio perform:@"resume" arguments:@[]];
    XCTAssertFalse(playing()); // wait for system permission before playing
    end(YES); XCTAssertTrue(playing());
    begin(); [audio perform:@"stop" arguments:@[]]; end(YES);
    XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"handle"], @0);
    [audio perform:@"play" arguments:@[path]]; begin();
    NSNumber *replacement = [audio perform:@"play" arguments:@[path]];
    [audio perform:@"pause" arguments:@[]]; end(YES);
    XCTAssertFalse(playing());
    XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"handle"], replacement);
    [audio perform:@"stop" arguments:@[]];
    [NSFileManager.defaultManager removeItemAtPath:path error:nil];
}
- (void)testHTTPPlaybackRangesFailureAndRecovery {
    NSString *path = [self makeWav:1800];
    AudioHTTPFixture *server = [[AudioHTTPFixture alloc] initWithAudio:[NSData dataWithContentsOfFile:path]];
    XCTAssertNotNil(server);
    if (!server) { [NSFileManager.defaultManager removeItemAtPath:path error:nil]; return; }
    BerrryAudioPlayer *audio = [BerrryAudioPlayer new];
    NSString *base = [NSString stringWithFormat:@"http://127.0.0.1:%u", server.port];
    @try {
        XCTAssertGreaterThan([[audio perform:@"play" arguments:@[[base stringByAppendingString:@"/audio.wav"]]] integerValue], 0);
        [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"position"] doubleValue] > 50; } timeout:8];
        XCTAssertGreaterThan(server.requests, 0u);
        XCTAssertGreaterThan(server.ranges, 0u);
        XCTAssertEqualWithAccuracy([[audio perform:@"status" arguments:@[]][@"duration"] doubleValue], 1800, 20);
        [audio perform:@"pause" arguments:@[]];
        [audio perform:@"seek" arguments:@[@1300]];
        [self waitFor:^BOOL { return fabs([[audio perform:@"status" arguments:@[]][@"position"] doubleValue] - 1300) < 40; } timeout:3];
        [audio perform:@"resume" arguments:@[]];
        [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"ended"] boolValue]; } timeout:4];
        [audio perform:@"play" arguments:@[[base stringByAppendingString:@"/missing.wav"]]];
        [self waitFor:^BOOL { return [audio perform:@"status" arguments:@[]][@"error"] != NSNull.null; } timeout:8];
        XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"playing"], @NO);
        [audio perform:@"play" arguments:@[[base stringByAppendingString:@"/audio.wav"]]];
        [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"position"] doubleValue] > 50; } timeout:8];
        XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"error"], NSNull.null);
        for (NSNumber *stopFirst in @[@NO, @YES]) {
            NSUInteger stalls = server.stalls;
            NSNumber *waiting = [audio perform:@"play" arguments:@[[base stringByAppendingString:@"/stall.wav"]]];
            [self waitFor:^BOOL { return server.stalls > stalls; } timeout:5];
            if (stopFirst.boolValue) {
                [audio perform:@"stop" arguments:@[]];
                XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"handle"], @0);
            }
            NSString *freshURL = [base stringByAppendingFormat:@"/audio.wav?replacement=%@", NSUUID.UUID.UUIDString];
            NSNumber *replacement = [audio perform:@"play" arguments:@[freshURL]];
            XCTAssertGreaterThan(replacement.integerValue, waiting.integerValue);
            // New playback must start before the stalled server's two-second
            // timeout; this does not promise immediate platform socket teardown.
            [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"position"] doubleValue] > 50; } timeout:1.5];
            XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"handle"], replacement);
            XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"error"], NSNull.null);
        }
        NSLog(@"Audio HTTP probes: %lu stalled, %lu peer-closed before fixture cleanup", (unsigned long)server.stalls, (unsigned long)server.closedStalls);
    } @finally {
        [audio perform:@"stop" arguments:@[]];
        XCTAssertTrue([server stop]);
        [NSFileManager.defaultManager removeItemAtPath:path error:nil];
    }
}
- (void)testLocalPlaybackPauseSeekEndAndRecovery {
    // Exercise the actual decoder and clock, not a mocked transport.
    NSString *path = [self makeWav:1200];
    BerrryAudioPlayer *audio = [BerrryAudioPlayer new];
    NSNumber *handle = [audio perform:@"play" arguments:@[path]];
    XCTAssertGreaterThan(handle.integerValue, 0);
    [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"position"] doubleValue] > 50; } timeout:5];
    XCTAssertEqualWithAccuracy([[audio perform:@"status" arguments:@[]][@"duration"] doubleValue], 1200, 20);
    [audio perform:@"pause" arguments:@[]];
    NSDictionary *paused = [audio perform:@"status" arguments:@[]];
    XCTAssertEqualObjects(paused[@"playing"], @NO);
    [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.15]];
    XCTAssertEqualWithAccuracy([[audio perform:@"status" arguments:@[]][@"position"] doubleValue], [paused[@"position"] doubleValue], 40);
    XCTAssertEqualObjects([audio perform:@"seek" arguments:@[@700]], @YES);
    [self waitFor:^BOOL { return fabs([[audio perform:@"status" arguments:@[]][@"position"] doubleValue] - 700) < 40; } timeout:3];
    XCTAssertEqualObjects([audio perform:@"volume" arguments:@[@0.5]], @YES);
    XCTAssertEqualObjects([audio perform:@"seek" arguments:@[@"invalid"]], @NO);
    [audio perform:@"resume" arguments:@[]];
    [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"ended"] boolValue]; } timeout:4];
    XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"playing"], @NO);
    [audio perform:@"stop" arguments:@[]];
    XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"handle"], @0);
    XCTAssertEqualObjects([audio perform:@"play" arguments:@[@"javascript:bad"]], @0);
    XCTAssertNotEqualObjects([audio perform:@"status" arguments:@[]][@"error"], NSNull.null);
    NSNumber *next = [audio perform:@"play" arguments:@[path]];
    XCTAssertGreaterThan(next.integerValue, handle.integerValue);
    [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"position"] doubleValue] > 50; } timeout:5];
    XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"error"], NSNull.null);
    [audio perform:@"stop" arguments:@[]];
    [NSFileManager.defaultManager removeItemAtPath:path error:nil];
}
- (void)testNativeQueueAdvancesWithoutJSPollingAndPreservesSession {
    NSString *shortTrack = [self makeWav:350], *longTrack = [self makeWav:1000];
    BerrryAudioPlayer *audio = [BerrryAudioPlayer new];
    NSArray *tracks = @[@{@"path":shortTrack}, @{@"path":longTrack}];
    @try {
        NSNumber *handle = [audio perform:@"queue" arguments:@[tracks, @0]];
        XCTAssertGreaterThan(handle.integerValue, 0);
        [audio perform:@"volume" arguments:@[@0.25]];
        // Only read the native status here; no JS queue advancement runs.
        [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"index"] integerValue] == 1; } timeout:4];
        NSDictionary *status = [audio perform:@"status" arguments:@[]];
        XCTAssertEqualObjects(status[@"handle"], handle);
        XCTAssertEqualObjects(status[@"queueOwned"], @YES);
        XCTAssertEqualWithAccuracy([status[@"volume"] doubleValue], 0.25, 0.001);
        [audio perform:@"pause" arguments:@[]];
        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.45]];
        XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"index"], @1);
        [audio perform:@"seek" arguments:@[@850]];
        [audio perform:@"resume" arguments:@[]];
        [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"index"] integerValue] == 0; } timeout:4];
        XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"handle"], handle);
        [audio perform:@"stop" arguments:@[]];
        XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"queueOwned"], @NO);
        NSNumber *streamHandle = [audio perform:@"queue" arguments:@[@[@{@"path":shortTrack, @"stream":@YES}, @{@"path":longTrack}], @0]];
        [self waitFor:^BOOL { return [[audio perform:@"status" arguments:@[]][@"ended"] boolValue]; } timeout:4];
        XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"index"], @0);
        XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"handle"], streamHandle);
        for (NSArray *invalid in @[@[@[], @0], @[tracks, @(-1)], @[tracks, @2], @[@[@{}], @0]]) {
            XCTAssertEqualObjects([audio perform:@"queue" arguments:invalid], @0);
            XCTAssertNotEqualObjects([audio perform:@"status" arguments:@[]][@"error"], NSNull.null);
        }
    } @finally {
        [audio perform:@"stop" arguments:@[]];
        [NSFileManager.defaultManager removeItemAtPath:shortTrack error:nil];
        [NSFileManager.defaultManager removeItemAtPath:longTrack error:nil];
    }
}
- (void)testSystemMetadataAndQueueControls {
    NSString *path = [self makeWav:5000];
    BerrryAudioPlayer *audio = [BerrryAudioPlayer new];
    MPNowPlayingInfoCenter *info = MPNowPlayingInfoCenter.defaultCenter;
    MPRemoteCommandCenter *commands = MPRemoteCommandCenter.sharedCommandCenter;
    @try {
        NSNumber *handle = [audio perform:@"queue" arguments:@[@[@{@"path":path, @"name":@"First fixture"}, @{@"path":path, @"name":@"Second fixture"}], @0]];
        [self waitFor:^BOOL { return [info.nowPlayingInfo[MPMediaItemPropertyPlaybackDuration] doubleValue] > 0; } timeout:5];
        XCTAssertEqualObjects(info.nowPlayingInfo[MPMediaItemPropertyTitle], @"First fixture");
        XCTAssertEqualObjects(info.nowPlayingInfo[MPNowPlayingInfoPropertyPlaybackQueueCount], @2);
        XCTAssertTrue(commands.nextTrackCommand.enabled);
        XCTAssertTrue(commands.previousTrackCommand.enabled);
        XCTAssertTrue(commands.changePlaybackPositionCommand.enabled);
        [audio perform:@"next" arguments:@[]];
        XCTAssertEqualObjects(info.nowPlayingInfo[MPMediaItemPropertyTitle], @"Second fixture");
        XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"handle"], handle);
        [audio perform:@"pause" arguments:@[]];
        [audio perform:@"previous" arguments:@[]];
        XCTAssertEqualObjects(info.nowPlayingInfo[MPMediaItemPropertyTitle], @"First fixture");
        XCTAssertEqualObjects([audio perform:@"status" arguments:@[]][@"playing"], @NO);
        XCTAssertEqualObjects(info.nowPlayingInfo[MPNowPlayingInfoPropertyPlaybackRate], @0);
        [audio perform:@"queue" arguments:@[@[@{@"path":path, @"name":@"Live fixture", @"stream":@YES}], @0]];
        XCTAssertEqualObjects(info.nowPlayingInfo[MPNowPlayingInfoPropertyIsLiveStream], @YES);
        XCTAssertFalse(commands.changePlaybackPositionCommand.enabled);
        XCTAssertFalse(commands.nextTrackCommand.enabled);
        [audio perform:@"stop" arguments:@[]];
        XCTAssertNil(info.nowPlayingInfo);
        XCTAssertFalse(commands.playCommand.enabled);
    } @finally {
        [audio perform:@"stop" arguments:@[]];
        [NSFileManager.defaultManager removeItemAtPath:path error:nil];
    }
}
// Tap-to-first-audio on real radio streams for each start mode, interleaved
// per station so network drift hits every mode alike. Network only:
// TEST_RUNNER_BERRRY_AUDIO_NETWORK_TEST=1. Prints one line per run and a
// summary; asserts only that the default mode started something.
- (void)testRadioStartLatencyByStartMode {
    if (!NSProcessInfo.processInfo.environment[@"BERRRY_AUDIO_NETWORK_TEST"]) return;
    NSArray *stations = @[@"https://funkyradio.streamingmedia.it/play.mp3",
                          @"https://st01.sslstream.dlf.de/dlf/01/128/mp3/stream.mp3?aggregator=web",
                          @"https://icecast.multhielemedia.de/listen/kontrafunk/radio.mp3",
                          @"https://listen.radioking.com/radio/467555/stream/523739",
                          @"https://st01.sslstream.dlf.de/dlf/01/low/aac/stream.aac?aggregator=web"];
    // 3 = immediate start of a stream whose final URL was resolved 2s
    // earlier (the radio prewarms the page as soon as it is on screen).
    // Every run is a radio queue item with tuning static; static=ms is how
    // long the play call took to have the static sounding.
    NSArray *modes = @[@0, @1, @3];
    NSArray *names = @[@"play", @"immediate", @"nowait", @"resolved"];
    NSInteger rounds = [NSProcessInfo.processInfo.environment[@"BERRRY_AUDIO_ROUNDS"] integerValue] ?: 3;
    NSMutableDictionary<NSNumber *, NSMutableArray *> *times = [NSMutableDictionary dictionary];
    BerrryAudioPlayer *audio = [BerrryAudioPlayer new];
    @try {
        for (NSInteger round = 0; round < rounds; round++) {
            for (NSString *url in stations) {
                for (NSNumber *mode in modes) {
                    [BerrryAudioPlayer setStartModeForTesting:mode.integerValue == 3 ? 1 : mode.integerValue];
                    if (mode.integerValue == 3) {
                        [audio perform:@"prewarm" arguments:@[@[url]]];
                        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:2]];
                    }
                    CFTimeInterval t0 = CACurrentMediaTime();
                    [audio perform:@"queue" arguments:@[@[@{@"path":url, @"name":@"Radio", @"stream":@YES, @"tuning":@YES}], @0]];
                    BOOL tuning = [[audio perform:@"status" arguments:@[]][@"tuning"] boolValue];
                    double staticMs = tuning ? (CACurrentMediaTime() - t0) * 1000 : -1;
                    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:15];
                    NSDictionary *st = nil;
                    while (deadline.timeIntervalSinceNow > 0) {
                        st = [audio perform:@"status" arguments:@[]];
                        if ([st[@"position"] doubleValue] > 0 || st[@"error"] != NSNull.null) break;
                        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
                    }
                    double ms = [st[@"position"] doubleValue] > 0 ? (CACurrentMediaTime() - t0) * 1000 : -1;
                    if (!times[mode]) times[mode] = [NSMutableArray array];
                    if (ms > 0) [times[mode] addObject:@(ms)];
                    if (ms > 0) [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.3]];
                    BOOL tuningAfter = [[audio perform:@"status" arguments:@[]][@"tuning"] boolValue];
                    printf("RADIOSTART round=%ld mode=%s ms=%.0f static=%.0f fadedAfterAudio=%d err=%s %s\n", (long)round, [names[mode.integerValue] UTF8String], ms, staticMs, ms > 0 && !tuningAfter,
                           st[@"error"] == NSNull.null ? "-" : [[st[@"error"] description] UTF8String], url.UTF8String);
                    [audio perform:@"stop" arguments:@[]];
                    [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:1]];
                }
            }
        }
    } @finally {
        [audio perform:@"stop" arguments:@[]];
        [audio perform:@"prewarm" arguments:@[@[]]];
        [BerrryAudioPlayer setStartModeForTesting:1];
    }
    NSMutableString *summary = [NSMutableString string];
    for (NSNumber *mode in modes) {
        NSArray *v = [times[mode] sortedArrayUsingSelector:@selector(compare:)];
        double sum = 0; for (NSNumber *n in v) sum += n.doubleValue;
        [summary appendFormat:@"RADIOSUMMARY mode=%@ n=%lu median=%.0f mean=%.0f min=%.0f max=%.0f\n", names[mode.integerValue], (unsigned long)v.count,
            v.count ? [v[v.count / 2] doubleValue] : -1, v.count ? sum / v.count : -1, v.count ? [v.firstObject doubleValue] : -1, v.count ? [v.lastObject doubleValue] : -1];
    }
    printf("%s", summary.UTF8String);
    XCTAttachment *att = [XCTAttachment attachmentWithString:summary];
    att.lifetime = XCTAttachmentLifetimeKeepAlways;
    [self addAttachment:att];
    XCTAssertGreaterThan(times[@0].count, 0u);
}
// Does a fast start stutter? Plays each station for 20s after first audio
// per start mode and reports how far the play position fell behind the wall
// clock (time spent stalled) and how many times it went back to buffering.
// Network only, like the latency test.
- (void)testRadioSustainedPlaybackByStartMode {
    if (!NSProcessInfo.processInfo.environment[@"BERRRY_AUDIO_NETWORK_TEST"]) return;
    NSArray *stations = @[@"https://funkyradio.streamingmedia.it/play.mp3",
                          @"https://st01.sslstream.dlf.de/dlf/01/128/mp3/stream.mp3?aggregator=web",
                          @"https://icecast.multhielemedia.de/listen/kontrafunk/radio.mp3",
                          @"https://listen.radioking.com/radio/467555/stream/523739",
                          @"https://st01.sslstream.dlf.de/dlf/01/low/aac/stream.aac?aggregator=web"];
    NSArray *names = @[@"play", @"immediate", @"nowait", @"resolved"];
    BerrryAudioPlayer *audio = [BerrryAudioPlayer new];
    @try {
        for (NSString *url in stations) {
            for (NSNumber *mode in @[@0, @1, @3]) {
                [BerrryAudioPlayer setStartModeForTesting:mode.integerValue == 3 ? 1 : mode.integerValue];
                if (mode.integerValue == 3) {
                    [audio perform:@"prewarm" arguments:@[@[url]]];
                    [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:2]];
                }
                [audio perform:@"play" arguments:@[url]];
                NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:15];
                while (deadline.timeIntervalSinceNow > 0 && [[audio perform:@"status" arguments:@[]][@"position"] doubleValue] <= 0)
                    [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
                double p0 = [[audio perform:@"status" arguments:@[]][@"position"] doubleValue];
                CFTimeInterval t0 = CACurrentMediaTime();
                NSUInteger rebuffers = 0; BOOL wasBuffering = NO;
                while (p0 > 0 && CACurrentMediaTime() - t0 < 20) {
                    [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
                    BOOL buffering = [[audio perform:@"status" arguments:@[]][@"buffering"] boolValue];
                    if (buffering && !wasBuffering) rebuffers++;
                    wasBuffering = buffering;
                }
                double played = [[audio perform:@"status" arguments:@[]][@"position"] doubleValue] - p0;
                double wall = (CACurrentMediaTime() - t0) * 1000;
                printf("RADIOSUSTAIN mode=%s started=%d played=%.0f wall=%.0f behind=%.0f rebuffers=%lu %s\n",
                       [names[mode.integerValue] UTF8String], p0 > 0, played, wall, wall - played, (unsigned long)rebuffers, url.UTF8String);
                [audio perform:@"stop" arguments:@[]];
                [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:1]];
            }
        }
    } @finally {
        [audio perform:@"stop" arguments:@[]];
        [audio perform:@"prewarm" arguments:@[@[]]];
        [BerrryAudioPlayer setStartModeForTesting:1];
    }
}
@end
