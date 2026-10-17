#import <XCTest/XCTest.h>
#import <AVFoundation/AVFoundation.h>
#import "../PCMPlayer.h"
@interface PCMPlayerTests : XCTestCase
@end
@implementation PCMPlayerTests
- (NSData *)silence:(NSUInteger)frames { return [NSMutableData dataWithLength:frames*2]; }
- (void)testPlaybackDrainsAndStopCancelsPendingWrites {
    BerrryPCMPlayer *player = [BerrryPCMPlayer new];
    XCTAssertTrue([[player start][@"playing"] boolValue]);
    XCTestExpectation *played = [self expectationWithDescription:@"played"];
    [player write:[self silence:4410] completion:^(NSDictionary *result) {
        XCTAssertEqualObjects(result[@"data"], @4410); [played fulfill];
    }];
    [self waitForExpectationsWithTimeout:5 handler:nil];
    XCTAssertEqualObjects(player.status[@"queued"], @0);
    XCTAssertGreaterThan([player.status[@"frames"] longLongValue], 0);
    XCTestExpectation *cancelled = [self expectationWithDescription:@"cancelled"];
    [player write:[self silence:44100] completion:^(NSDictionary *result) {
        XCTAssertNotNil(result[@"error"]); [cancelled fulfill];
    }];
    [player stop]; [self waitForExpectationsWithTimeout:2 handler:nil];
    XCTAssertFalse([player.status[@"playing"] boolValue]);
    XCTAssertTrue([[player start][@"playing"] boolValue]);
    XCTestExpectation *recovered = [self expectationWithDescription:@"recovered"];
    [player write:[self silence:4410] completion:^(NSDictionary *result) {
        XCTAssertEqualObjects(result[@"data"], @4410); [recovered fulfill];
    }];
    [self waitForExpectationsWithTimeout:5 handler:nil]; [player stop];
}
- (void)testBoundsAndInterruption {
    BerrryPCMPlayer *player = [BerrryPCMPlayer new];
    __block NSUInteger rejected = 0;
    [player write:[self silence:2] completion:^(NSDictionary *result) { if (result[@"error"]) rejected++; }];
    XCTAssertTrue([[player start][@"playing"] boolValue]);
    for (NSData *data in @[[NSData data], [NSMutableData dataWithLength:3], [self silence:3*1024*1024]])
        [player write:data completion:^(NSDictionary *result) { if (result[@"error"]) rejected++; }];
    XCTAssertEqual(rejected, 4);
    __block NSUInteger cancelled = 0;
    for (int i=0;i<8;i++) [player write:[self silence:44100] completion:^(NSDictionary *result) { if (result[@"error"]) cancelled++; }];
    [player write:[self silence:44100] completion:^(NSDictionary *result) { if (result[@"error"]) rejected++; }];
    XCTAssertEqual(rejected, 5);
    [NSNotificationCenter.defaultCenter postNotificationName:AVAudioSessionInterruptionNotification object:AVAudioSession.sharedInstance userInfo:@{AVAudioSessionInterruptionTypeKey:@(AVAudioSessionInterruptionTypeBegan)}];
    XCTAssertEqual(cancelled, 8); XCTAssertFalse([player.status[@"playing"] boolValue]);
}
@end
