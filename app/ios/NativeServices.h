#import <UIKit/UIKit.h>

@interface BerrryNativeServices : NSObject
- (instancetype)initWithCanvas:(UIView *)canvas;
- (id)perform:(NSString *)operation arguments:(NSArray *)arguments;
- (void)request:(NSString *)operation arguments:(NSArray *)arguments completion:(void (^)(NSDictionary *))completion;
@end
