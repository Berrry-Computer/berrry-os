#import <XCTest/XCTest.h>
#import "../AgentSettings.h"
@interface AgentSettingsTests : XCTestCase
@end
@implementation AgentSettingsTests
- (void)testCredentialStorageAndCommandOverrides {
    BerrryAgentSettings *settings = [[BerrryAgentSettings alloc] initWithService:[@"com.berrry.tests.fx." stringByAppendingString:NSUUID.UUID.UUIDString]];
    NSError *error;
    @try {
        XCTAssertEqual([settings configuration:&error].count,0); XCTAssertNil(error);
        XCTAssertTrue([settings saveKey:@"fixture-key-not-a-credential" model:@"openai/test-model" error:&error]);
        XCTAssertEqualObjects([settings configuration:&error][@"model"],@"openai/test-model");
        NSDictionary *overrides = [settings overridesForEnvironment:@{} error:&error];
        XCTAssertEqualObjects(overrides[@"AI_GATEWAY_API_KEY"],@"fixture-key-not-a-credential");
        XCTAssertEqualObjects(overrides[@"FX_MODEL"],@"openai/test-model");
        XCTAssertTrue([settings saveKey:nil model:@"other/model" error:&error]);
        XCTAssertEqualObjects([settings configuration:&error][@"key"],@"fixture-key-not-a-credential");
        XCTAssertEqualObjects([settings configuration:&error][@"model"],@"other/model");
        for (NSString *override in @[@"AI_GATEWAY_API_KEY",@"FX_GATEWAY_BASE_URL",@"FX_GATEWAY_CHAT_URL"]) {
            XCTAssertNil([settings overridesForEnvironment:@{override:@"explicit"} error:&error][@"AI_GATEWAY_API_KEY"]);
        }
        XCTAssertNil([settings overridesForEnvironment:@{@"FX_MODEL":@"explicit"} error:&error][@"FX_MODEL"]);
        XCTAssertFalse([settings saveKey:@"bad\nkey" model:@"valid/model" error:&error]);
        XCTAssertEqualObjects([settings configuration:nil][@"key"],@"fixture-key-not-a-credential");
        XCTAssertTrue([settings remove:nil]);
        XCTAssertEqual([settings configuration:nil].count,0);
    } @finally { [settings remove:nil]; }
}
@end
