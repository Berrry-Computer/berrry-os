#import <Foundation/Foundation.h>
/* env.photos (lib/_photos.js): the Photos library through PhotoKit. Albums,
 * assets newest first, thumbnails and full views exported as baseline JPEGs
 * into Library/Caches/berrry-photos (engine/raster.c decodes those with
 * stb_image; HEIC it cannot), an asset's original file copied out for an
 * agent, and saving an image file into the library. */
@interface BerrryPhotosProvider : NSObject
- (NSString *)status;
- (void)request:(NSString *)method arguments:(NSArray *)arguments completion:(void (^)(NSDictionary *))completion;
@end
