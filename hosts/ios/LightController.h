#import <UIKit/UIKit.h>

@interface BerrryLightController : NSObject
- (instancetype)initWithScreen:(UIScreen *)screen;
- (NSDictionary *)status;
- (NSDictionary *)setTorch:(BOOL)on;
- (BOOL)setBrightness:(double)level;
- (void)reset;
// Brightness is only applied while this says the app is active. Defaults to
// UIApplication's state; tests replace it to stay independent of the host.
@property(nonatomic, copy) BOOL (^applicationActive)(void);
@end
