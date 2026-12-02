#import <UIKit/UIKit.h>
@interface BerrryCameraController : NSObject
@property(nonatomic,readonly) UIView *preview;
@property(atomic,readonly) NSDictionary *status;
- (instancetype)initWithDirectory:(NSString *)directory;
- (void)start;
- (void)stop;
- (void)flip;
- (void)setFlash:(BOOL)enabled;
- (void)setExposure:(float)bias;
- (void)focusAtPoint:(CGPoint)point;
- (void)capture;
- (void)captureMonochrome:(BOOL)monochrome;
// Shared by the photo delegate and storage tests; returns a unique upright JPEG.
+ (NSString *)savePhotoData:(NSData *)data directory:(NSString *)directory error:(NSError **)error;
+ (NSString *)savePhotoData:(NSData *)data directory:(NSString *)directory monochrome:(BOOL)monochrome error:(NSError **)error;
@end
