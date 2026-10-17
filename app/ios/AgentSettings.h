#import <Foundation/Foundation.h>
@interface BerrryAgentSettings : NSObject
+ (instancetype)shared;
- (instancetype)initWithService:(NSString *)service;
- (NSDictionary *)configuration:(NSError **)error;
// nil key preserves an existing key; nonempty key replaces it atomically with model.
- (BOOL)saveKey:(NSString *)key model:(NSString *)model error:(NSError **)error;
- (BOOL)remove:(NSError **)error;
- (NSDictionary *)overridesForEnvironment:(NSDictionary *)environment error:(NSError **)error;
@end
