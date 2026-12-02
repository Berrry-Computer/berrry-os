#import <XCTest/XCTest.h>
#import <AVFoundation/AVFoundation.h>
#import <UIKit/UIKit.h>
#import "../AudioCapture.h"
@interface BerrryAudioCapture (Testing)
- (void)acceptBuffer:(AVAudioPCMBuffer *)buffer generation:(NSUInteger)generation;
- (void)requestPermission:(void (^)(BOOL))completion;
- (void)begin:(BOOL)record;
@end
@interface PermissionCapture : BerrryAudioCapture
@property(nonatomic,copy) void (^permission)(BOOL);
@property(nonatomic) NSUInteger starts;
@end
@implementation PermissionCapture
- (void)requestPermission:(void (^)(BOOL))completion { self.permission = completion; }
- (void)begin:(BOOL)record { self.starts++; }
@end
@interface AudioCaptureTests : XCTestCase
@end
@implementation AudioCaptureTests
- (void)drainMainQueue {
    XCTestExpectation *done = [self expectationWithDescription:@"main callbacks"];
    dispatch_async(dispatch_get_main_queue(), ^{ [done fulfill]; });
    [self waitForExpectationsWithTimeout:2 handler:nil];
}
- (void)testPermissionCompletionCannotRestartAfterExit {
    PermissionCapture *capture = [[PermissionCapture alloc] initWithDirectory:NSTemporaryDirectory()];
    [capture perform:@"start" arguments:@[@"listen"]];
    XCTAssertEqualObjects([capture perform:@"status" arguments:@[]][@"state"], @"requesting");
    [capture stop]; capture.permission(YES); [self drainMainQueue];
    XCTAssertEqual(capture.starts, 0);
    [capture perform:@"start" arguments:@[@"record"]];
    capture.permission(NO); [self drainMainQueue];
    NSDictionary *status = [capture perform:@"status" arguments:@[]];
    XCTAssertEqualObjects(status[@"state"], @"error");
    XCTAssertTrue([status[@"error"] containsString:@"denied"]);
}
- (void)testInterruptionBackgroundAndPlaybackCancelPendingPermission {
    for (NSString *name in @[UIApplicationDidEnterBackgroundNotification, AVAudioSessionInterruptionNotification, @"BerrryAudioPlaybackWillStart"]) {
        PermissionCapture *capture = [[PermissionCapture alloc] initWithDirectory:NSTemporaryDirectory()];
        [capture perform:@"start" arguments:@[@"listen"]];
        [NSNotificationCenter.defaultCenter postNotificationName:name object:nil userInfo:@{AVAudioSessionInterruptionTypeKey:@(AVAudioSessionInterruptionTypeBegan)}];
        capture.permission(YES); [self drainMainQueue];
        XCTAssertEqual(capture.starts, 0);
        XCTAssertEqualObjects([capture perform:@"status" arguments:@[]][@"state"], @"error");
    }
}
- (void)testOldTapCannotPublishAfterStopOrIntoNewSession {
    BerrryAudioCapture *capture = [[BerrryAudioCapture alloc] initWithDirectory:NSTemporaryDirectory()];
    AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:48000 channels:1];
    AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:format frameCapacity:2048];
    buffer.frameLength = 2048;
    [capture stop];
    [capture acceptBuffer:buffer generation:0];
    XCTAssertEqual([[capture perform:@"samples" arguments:@[]][@"samples"] count], 0);
    [capture acceptBuffer:buffer generation:1];
    XCTAssertEqual([[capture perform:@"samples" arguments:@[]][@"samples"] count], 2048);
    [capture stop];
    [capture acceptBuffer:buffer generation:1];
    XCTAssertEqual([[capture perform:@"samples" arguments:@[]][@"samples"] count], 0);
}
- (void)testSampleRateChangeDoesNotMixWindows {
    BerrryAudioCapture *capture = [[BerrryAudioCapture alloc] initWithDirectory:NSTemporaryDirectory()];
    for (NSNumber *rate in @[@48000, @44100]) {
        AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:rate.doubleValue channels:1];
        AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:format frameCapacity:2048];
        buffer.frameLength = 2048;
        [capture acceptBuffer:buffer generation:0];
    }
    NSDictionary *packet = [capture perform:@"samples" arguments:@[]];
    XCTAssertEqual([packet[@"samples"] count], 2048);
    XCTAssertEqualObjects(packet[@"sampleRate"], @44100);
}
- (void)testSampleWindowPreservesRateAndNewestSamplesAndDrains {
    BerrryAudioCapture *capture = [[BerrryAudioCapture alloc] initWithDirectory:NSTemporaryDirectory()];
    AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:48000 channels:1];
    AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:format frameCapacity:5000];
    buffer.frameLength = 5000;
    for (NSUInteger i=0;i<5000;i++) buffer.floatChannelData[0][i] = i / 10000.0;
    [capture acceptBuffer:buffer generation:0]; [capture acceptBuffer:buffer generation:0];
    NSDictionary *packet = [capture perform:@"samples" arguments:@[]];
    NSArray *samples = packet[@"samples"];
    XCTAssertEqualObjects(packet[@"sampleRate"], @48000);
    XCTAssertEqual(samples.count, 8192);
    XCTAssertEqualWithAccuracy([samples.firstObject doubleValue], 0.1808, 0.0001);
    XCTAssertEqualWithAccuracy([samples.lastObject doubleValue], 0.4999, 0.0001);
    XCTAssertEqual([[capture perform:@"samples" arguments:@[]][@"samples"] count], 0);
    [capture acceptBuffer:buffer generation:0]; [capture stop];
    XCTAssertEqual([[capture perform:@"samples" arguments:@[]][@"samples"] count], 0);
}
@end
