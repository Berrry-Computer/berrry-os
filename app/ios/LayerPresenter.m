#import "LayerPresenter.h"
#import "LayerGL.h"

/* One retained layer: a holder (screen-space clip, opacity, z) carrying the
 * content layer (texture, affine transform). Keys on the holder record which
 * pixels the content layer shows, so unchanged textures are never re-uploaded. */
static NSString *const kSerial = @"berrrySerial";
static NSString *const kVersion = @"berrryVersion";
/* App GL surface handle (0 = ordinary pixels); kVersion is then its frame. */
static NSString *const kGLSurface = @"berrryGLSurface";

@interface BerrryLayerPresenter ()
@property(nonatomic, weak) UIView *view;
@property(nonatomic, strong) CALayer *container;
@property(nonatomic, strong) NSMutableDictionary<NSNumber *, CALayer *> *holders;
@property(nonatomic, readwrite) NSUInteger uploads;
@property(nonatomic, readwrite) NSUInteger frames;
@end

@implementation BerrryLayerPresenter
- (instancetype)initWithView:(UIView *)view {
    if ((self = [super init])) {
        _view = view;
        _holders = [NSMutableDictionary dictionary];
        _pixelsPerPoint = view.contentScaleFactor > 0 ? view.contentScaleFactor : 1;
        _container = [CALayer layer];
        _container.anchorPoint = CGPointZero;
        _container.frame = view.bounds;
        _container.masksToBounds = YES;
        // Sublayers are placed in raster pixels; the container maps them to points.
        CGFloat s = 1.0 / _pixelsPerPoint;
        _container.sublayerTransform = CATransform3DMakeScale(s, s, 1);
        [view.layer insertSublayer:_container atIndex:0];
    }
    return self;
}

- (NSUInteger)liveLayers { return self.holders.count; }

- (void)setPixelsPerPoint:(CGFloat)pixelsPerPoint {
    _pixelsPerPoint = pixelsPerPoint > 0 ? pixelsPerPoint : 1;
    CGFloat s = 1.0 / _pixelsPerPoint;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.container.sublayerTransform = CATransform3DMakeScale(s, s, 1);
    [CATransaction commit];
}

static CGImageRef image_from_item(const LayerSceneItem *it) {
    size_t bytes = (size_t)it->tex_w * it->tex_h * 4;
    // A copy: the engine reuses or frees the texture after this frame.
    CFDataRef data = CFDataCreate(NULL, (const UInt8 *)it->pixels, (CFIndex)bytes);
    if (!data) return NULL;
    CGDataProviderRef provider = CGDataProviderCreateWithCFData(data);
    CFRelease(data);
    CGColorSpaceRef colors = CGColorSpaceCreateDeviceRGB();
    // 0xAABBGGRR in memory is bytes R,G,B,A: straight (not premultiplied) alpha.
    CGImageRef image = CGImageCreate((size_t)it->tex_w, (size_t)it->tex_h, 8, 32,
        (size_t)it->tex_w * 4, colors,
        (CGBitmapInfo)kCGImageAlphaLast | kCGBitmapByteOrderDefault,
        provider, NULL, false, kCGRenderingIntentDefault);
    CGColorSpaceRelease(colors);
    CGDataProviderRelease(provider);
    return image;
}

/* The newest finished frame of the holder's GL surface, if it is newer than
 * the one shown. The IOSurface itself is the contents: no copy. */
- (BOOL)showGLFrame:(CALayer *)holder content:(CALayer *)content {
    int surface = [[holder valueForKey:kGLSurface] intValue];
    uint32_t serial = [[holder valueForKey:kSerial] unsignedIntValue];
    uint32_t shown = [[holder valueForKey:kVersion] unsignedIntValue];
    uint32_t frame = 0;
    CVPixelBufferRef pb = berrry_gl_copy_frame(surface, serial, &frame);
    if (!pb) return NO;
    BOOL changed = !content.contents || frame != shown;
    if (changed) {
        IOSurfaceRef io = CVPixelBufferGetIOSurface(pb);
        if (io) {
            content.contents = (__bridge id)io;
            [holder setValue:@(frame) forKey:kVersion];
        }
    }
    CVPixelBufferRelease(pb);
    return changed;
}

/* The GL thread finished frames: swap them in without a scene pass. */
- (void)refreshGL {
    if (!self.holders.count) return;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    for (CALayer *holder in self.holders.allValues) {
        if ([[holder valueForKey:kGLSurface] intValue] <= 0) continue;
        [self showGLFrame:holder content:holder.sublayers.firstObject];
    }
    [CATransaction commit];
}

- (void)takeDown {
    for (CALayer *holder in self.holders.allValues) [holder removeFromSuperlayer];
    [self.holders removeAllObjects];
}

- (int)present:(const LayerSceneItem *)items count:(int)count {
    UIView *view = self.view;
    if (!view) return 0;
    [CATransaction begin];
    // The engine's clock drives every in-between frame; CA must not tween.
    [CATransaction setDisableActions:YES];
    if (!CGRectEqualToRect(self.container.frame, view.bounds)) self.container.frame = view.bounds;
    if (!items || count <= 0) {
        [self takeDown];
        [CATransaction commit];
        return 1;
    }
    self.frames++;
    CGFloat ppp = self.pixelsPerPoint;
    CGRect screen = CGRectMake(0, 0, view.bounds.size.width * ppp, view.bounds.size.height * ppp);
    NSMutableSet<NSNumber *> *seen = [NSMutableSet setWithCapacity:(NSUInteger)count];
    for (int i = 0; i < count; i++) {
        const LayerSceneItem *it = &items[i];
        BOOL gl = it->gl_surface > 0;
        if ((!gl && !it->pixels) || it->tex_w <= 0 || it->tex_h <= 0) continue;
        NSNumber *key = @(it->slot);
        [seen addObject:key];
        CALayer *holder = self.holders[key];
        CALayer *content;
        if (!holder) {
            holder = [CALayer layer];
            holder.anchorPoint = CGPointZero;
            content = [CALayer layer];
            content.anchorPoint = CGPointZero;
            content.contentsGravity = kCAGravityResize;
            [holder addSublayer:content];
            [self.container addSublayer:holder];
            self.holders[key] = holder;
        } else {
            content = holder.sublayers.firstObject;
        }
        // Contents: only when this slot shows other pixels than last frame.
        uint32_t serial = [[holder valueForKey:kSerial] unsignedIntValue];
        uint32_t version = [[holder valueForKey:kVersion] unsignedIntValue];
        if (gl) {
            [holder setValue:@(it->gl_surface) forKey:kGLSurface];
            if (serial != it->texture_serial) content.contents = nil;
            [holder setValue:@(it->texture_serial) forKey:kSerial];
            [self showGLFrame:holder content:content];
        } else if (!content.contents || serial != it->texture_serial || version != it->texture_version) {
            CGImageRef image = image_from_item(it);
            if (image) {
                content.contents = (__bridge id)image;
                CGImageRelease(image);
                self.uploads++;
            }
            [holder setValue:@(it->texture_serial) forKey:kSerial];
            [holder setValue:@(it->texture_version) forKey:kVersion];
            [holder setValue:@0 forKey:kGLSurface];
        }
        // Holder = the clip rect in screen pixels (or the whole screen).
        CGRect clip = it->clipped
            ? CGRectMake(it->clip[0], it->clip[1], it->clip[2] - it->clip[0], it->clip[3] - it->clip[1])
            : screen;
        holder.frame = clip;
        holder.masksToBounds = it->clipped ? YES : NO;
        holder.zPosition = i;
        holder.opacity = it->opacity;
        // Content = the texture, mapped by the engine's affine, relative to the holder.
        // A GL surface is stretched over the layer (Android draws it as the
        // layer's quad), and its rows run bottom-up: flip it upright first.
        int bw = gl ? it->layer_w : it->tex_w, bh = gl ? it->layer_h : it->tex_h;
        content.bounds = CGRectMake(0, 0, bw, bh);
        content.position = CGPointZero;
        CGAffineTransform m = CGAffineTransformMake(it->a, it->b, it->c, it->d,
                                                    it->tx - clip.origin.x, it->ty - clip.origin.y);
        if (gl) m = CGAffineTransformConcat(CGAffineTransformMake(1, 0, 0, -1, 0, bh), m);
        content.affineTransform = m;
        // Axis-aligned at scale 1 reads like the software path's nearest texel.
        BOOL exact = !gl && fabsf(it->b) < 1e-4f && fabsf(it->c) < 1e-4f &&
                     fabsf(it->a - 1) < 1e-4f && fabsf(it->d - 1) < 1e-4f;
        content.magnificationFilter = exact ? kCAFilterNearest : kCAFilterLinear;
        content.minificationFilter = exact ? kCAFilterNearest : kCAFilterLinear;
    }
    for (NSNumber *key in self.holders.allKeys) {
        if ([seen containsObject:key]) continue;
        [self.holders[key] removeFromSuperlayer];
        [self.holders removeObjectForKey:key];
    }
    [CATransaction commit];
    return 1;
}
@end

static BerrryLayerPresenter *g_presenter;

void berrry_set_layer_presenter(BerrryLayerPresenter *presenter) {
    if (g_presenter && g_presenter != presenter) [g_presenter present:NULL count:0];
    g_presenter = presenter;
    berrry_gl_set_frame_handler(^{ [g_presenter refreshGL]; });
}

int berrry_layer_presenter_present(const LayerSceneItem *items, int count) {
    if (!g_presenter) return 0;
    return [g_presenter present:items count:count];
}

int berrry_layer_presenter_live(void) {
    return g_presenter ? (int)g_presenter.liveLayers : 0;
}
