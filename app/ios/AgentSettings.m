#import "AgentSettings.h"
#import <Security/Security.h>
@implementation BerrryAgentSettings {
    NSString *_service;
}
+ (instancetype)shared {
    static BerrryAgentSettings *settings;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSString *service = @"com.berrry.fx.gateway";
#if DEBUG
        NSString *run = NSProcessInfo.processInfo.environment[@"BERRRY_TEST_RUN"];
        if ([[NSUUID alloc] initWithUUIDString:run ?: @""]) service = [service stringByAppendingFormat:@".test.%@", run];
#endif
        settings = [[self alloc] initWithService:service];
    });
    return settings;
}
- (instancetype)initWithService:(NSString *)service {
    if ((self = [super init])) _service = [service copy];
    return self;
}
- (NSMutableDictionary *)query {
    return [@{(__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,
              (__bridge id)kSecAttrService:_service,
              (__bridge id)kSecAttrAccount:@"gateway"} mutableCopy];
}
static BOOL result(OSStatus status, NSError **error) {
    if (status == errSecSuccess) return YES;
    if (error) *error = [NSError errorWithDomain:NSOSStatusErrorDomain code:status
        userInfo:@{NSLocalizedDescriptionKey:@"Unable to access Fx settings in Keychain."}];
    return NO;
}
- (NSDictionary *)configuration:(NSError **)error {
    NSMutableDictionary *query = [self query];
    query[(__bridge id)kSecReturnData] = @YES;
    query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
    CFTypeRef value = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &value);
    if (status == errSecItemNotFound) return @{};
    if (!result(status,error)) return nil;
    NSData *data = CFBridgingRelease(value);
    id config = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![config isKindOfClass:NSDictionary.class] || ![config[@"key"] isKindOfClass:NSString.class] || ![config[@"model"] isKindOfClass:NSString.class]) {
        result(errSecDecode,error); return nil;
    }
    return config;
}
- (BOOL)saveKey:(NSString *)key model:(NSString *)model error:(NSError **)error {
    NSDictionary *old = [self configuration:error];
    if (!old) return NO;
    NSString *value = key ?: old[@"key"] ?: @"";
    NSString *selected = [model stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet] ?: @"";
    if (value.length > 8192 || selected.length > 256 || [value rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound || [selected rangeOfCharacterFromSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].location != NSNotFound || [selected rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) {
        if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:EINVAL userInfo:@{NSLocalizedDescriptionKey:@"Enter a single-line API key and a model ID without spaces."}];
        return NO;
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:@{@"key":value,@"model":selected} options:0 error:nil];
    NSDictionary *attributes = @{(__bridge id)kSecValueData:data,
        (__bridge id)kSecAttrAccessible:(__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly};
    NSMutableDictionary *query = [self query];
    OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)attributes);
    if (status == errSecItemNotFound) {
        [query addEntriesFromDictionary:attributes];
        status = SecItemAdd((__bridge CFDictionaryRef)query,NULL);
    }
    return result(status,error);
}
- (BOOL)remove:(NSError **)error {
    OSStatus status = SecItemDelete((__bridge CFDictionaryRef)[self query]);
    return result(status == errSecItemNotFound ? errSecSuccess : status,error);
}
- (NSDictionary *)overridesForEnvironment:(NSDictionary *)environment error:(NSError **)error {
    NSDictionary *config = [self configuration:error];
    if (!config) return nil;
    NSMutableDictionary *values = [NSMutableDictionary dictionary];
    // Never send the saved gateway credential to a command's custom endpoint.
    if (!environment[@"AI_GATEWAY_API_KEY"] && !environment[@"FX_GATEWAY_BASE_URL"] && !environment[@"FX_GATEWAY_CHAT_URL"] && [config[@"key"] length])
        values[@"AI_GATEWAY_API_KEY"] = config[@"key"];
    if (!environment[@"FX_MODEL"] && [config[@"model"] length]) values[@"FX_MODEL"] = config[@"model"];
    return values;
}
@end
