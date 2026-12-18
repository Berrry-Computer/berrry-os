#import <TargetConditionals.h>
#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
#else
#import <AppKit/AppKit.h>   /* the Mac host (hosts/mac/BerrryMacView.m) */
#endif
#import "LayerPresenter.h"
#import "LayerGL.h"

/* One retained layer: a holder (screen-space clip, opacity, z) carrying the
 * content layer (texture, affine transform). The holder remembers what it was
 * last given, so a frame only touches properties that changed: Storm moves
 * 210+ cards every vsync, and setting a dozen properties on each through KVC
 * was the bulk of main's frame. */
@interface BerrryHolder : CALayer {
@public
    CALayer *content;
    uint32_t serial, version;  /* texture shown; for a GL surface, version = its frame */
    int gl;                    /* app GL surface handle, 0 = ordinary pixels */
    uint32_t seen;             /* presenter generation that last listed this slot */
    BOOL exact, placed;
    CGRect clip;
    int z;
    float opacity;
    CGRect bounds;
    CGAffineTransform m;
}
@end
@implementation BerrryHolder
@end

/* Pixels shared by several layers (Storm deals 52 faces to 210 cards) become
 * one CGImage, not one copy per card. */
@interface BerrryImage : NSObject {
@public
    uint32_t version, seen;
    CGImageRef image;
}
@end
@implementation BerrryImage
- (void)dealloc { if (image) CGImageRelease(image); }
@end

@interface BerrryLayerPresenter ()
@property(nonatomic, weak) BerrryLayerHostView *view;
@property(nonatomic, strong) CALayer *container;
@property(nonatomic, strong) NSMutableDictionary<NSNumber *, BerrryHolder *> *holders;
@property(nonatomic, strong) NSMutableDictionary<NSNumber *, BerrryImage *> *images;
@property(nonatomic) uint32_t generation;
@property(nonatomic, readwrite) NSUInteger uploads;
@property(nonatomic, readwrite) NSUInteger frames;
@end

@implementation BerrryLayerPresenter
/* Raster pixels per point: UIKit's contentScaleFactor, AppKit's backing
 * scale. The Mac view is flipped (y down), so its layer's geometry is too
 * and the sublayers below are placed exactly as on iOS. */
static CGFloat view_scale(BerrryLayerHostView *view) {
#if TARGET_OS_IPHONE
    return view.contentScaleFactor;
#else
    return view.window.backingScaleFactor;
#endif
}

- (instancetype)initWithView:(BerrryLayerHostView *)view {
    if ((self = [super init])) {
        _view = view;
        _holders = [NSMutableDictionary dictionary];
        _images = [NSMutableDictionary dictionary];
        _pixelsPerPoint = view_scale(view) > 0 ? view_scale(view) : 1;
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
    // A page swipe's slots (negative: backdrop, outgoing, incoming page) are
    // whole page bands, drawn opaque like the view's own frame (drawRect
    // skips alpha too). Straight alpha made Core Animation premultiply two
    // 12 MB bands on main in the commit after the reveal: ~30 ms there, the
    // dropped frames at the start of a drag on an iPad Air; opaque, ~10 ms.
    CGBitmapInfo alpha = it->slot < 0 ? kCGImageAlphaNoneSkipLast : kCGImageAlphaLast;
    CGImageRef image = CGImageCreate((size_t)it->tex_w, (size_t)it->tex_h, 8, 32,
        (size_t)it->tex_w * 4, colors,
        (CGBitmapInfo)alpha | kCGBitmapByteOrderDefault,
        provider, NULL, false, kCGRenderingIntentDefault);
    CGColorSpaceRelease(colors);
    CGDataProviderRelease(provider);
    return image;
}

/* The newest finished frame of the holder's GL surface, if it is newer than
 * the one shown. The IOSurface itself is the contents: no copy. */
- (BOOL)showGLFrame:(BerrryHolder *)holder {
    uint32_t frame = 0;
    CVPixelBufferRef pb = berrry_gl_copy_frame(holder->gl, holder->serial, &frame);
    if (!pb) return NO;
    BOOL changed = !holder->content.contents || frame != holder->version;
    if (changed) {
        IOSurfaceRef io = CVPixelBufferGetIOSurface(pb);
        if (io) {
            holder->content.contents = (__bridge id)io;
            holder->version = frame;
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
    for (BerrryHolder *holder in self.holders.allValues)
        if (holder->gl > 0) [self showGLFrame:holder];
    [CATransaction commit];
}

- (CGImageRef)imageFor:(const LayerSceneItem *)it {
    NSNumber *key = @(it->texture_serial);
    BerrryImage *entry = self.images[key];
    if (!entry || entry->version != it->texture_version || !entry->image) {
        CGImageRef image = image_from_item(it);
        if (!image) return NULL;
        if (!entry) { entry = [BerrryImage new]; self.images[key] = entry; }
        if (entry->image) CGImageRelease(entry->image);
        entry->image = image;
        entry->version = it->texture_version;
        self.uploads++;
    }
    entry->seen = self.generation;
    return entry->image;
}

- (void)takeDown {
    for (CALayer *holder in self.holders.allValues) [holder removeFromSuperlayer];
    [self.holders removeAllObjects];
    [self.images removeAllObjects];
}

/* The layers' color over the raster at one screen pixel. GL surfaces are not
 * read back; they count as see-through. */
static BerrryEdge edge_at(const LayerSceneItem *items, int count, float x, float y) {
    BerrryEdge e = { 0, 0, 0, 1 };
    for (int i = 0; i < count; i++) {
        const LayerSceneItem *it = &items[i];
        if (it->gl_surface > 0 || !it->pixels || it->tex_w <= 0 || it->tex_h <= 0) continue;
        if (it->clipped && (x < it->clip[0] || y < it->clip[1] || x >= it->clip[2] || y >= it->clip[3])) continue;
        float det = it->a * it->d - it->b * it->c;
        if (fabsf(det) < 1e-6f) continue;
        float dx = x - it->tx, dy = y - it->ty;
        float u = (it->d * dx - it->c * dy) / det, v = (it->a * dy - it->b * dx) / det;
        if (!(u >= 0 && v >= 0 && u < it->tex_w && v < it->tex_h)) continue;
        const uint8_t *p = (const uint8_t *)it->pixels + ((size_t)v * it->tex_w + (size_t)u) * 4;
        float alpha = p[3] / 255.0f * it->opacity, keep = 1 - alpha;
        e.r = e.r * keep + p[0] * alpha;
        e.g = e.g * keep + p[1] * alpha;
        e.b = e.b * keep + p[2] * alpha;
        e.through *= keep;
    }
    return e;
}

- (void)reportEdges:(const LayerSceneItem *)items count:(int)count {
    if (!self.edgesChanged) return;
    for (int i = 0; i < count; i++) if (items[i].slot < 0) return;  // page swipe
    float bottom = (float)floor(self.view.bounds.size.height * self.pixelsPerPoint) - 0.5f;
    self.edgesChanged(edge_at(items, count, 0.5f, 0.5f), edge_at(items, count, 0.5f, bottom));
}

- (int)present:(const LayerSceneItem *)items count:(int)count {
    BerrryLayerHostView *view = self.view;
    if (!view) return 0;
    [CATransaction begin];
    // The engine's clock drives every in-between frame; CA must not tween.
    [CATransaction setDisableActions:YES];
    if (!CGRectEqualToRect(self.container.frame, view.bounds)) self.container.frame = view.bounds;
    [self reportEdges:items count:items ? count : 0];
    if (!items || count <= 0) {
        [self takeDown];
        [CATransaction commit];
        return 1;
    }
    self.frames++;
    uint32_t gen = ++self.generation;
    CGFloat ppp = self.pixelsPerPoint;
    CGRect screen = CGRectMake(0, 0, view.bounds.size.width * ppp, view.bounds.size.height * ppp);
    for (int i = 0; i < count; i++) {
        const LayerSceneItem *it = &items[i];
        BOOL gl = it->gl_surface > 0;
        if ((!gl && !it->pixels) || it->tex_w <= 0 || it->tex_h <= 0) continue;
        NSNumber *key = @(it->slot);
        BerrryHolder *holder = self.holders[key];
        if (!holder) {
            holder = [BerrryHolder layer];
            holder.anchorPoint = CGPointZero;
            CALayer *content = [CALayer layer];
            content.anchorPoint = CGPointZero;
            content.contentsGravity = kCAGravityResize;
            content.position = CGPointZero;
            [holder addSublayer:content];
            holder->content = content;
            [self.container addSublayer:holder];
            self.holders[key] = holder;
        }
        holder->seen = gen;
        CALayer *content = holder->content;
        // Contents: only when this slot shows other pixels than last frame.
        if (gl) {
            if (holder->gl != it->gl_surface || holder->serial != it->texture_serial) {
                content.contents = nil;
                holder->version = 0;
            }
            holder->gl = it->gl_surface;
            holder->serial = it->texture_serial;
            [self showGLFrame:holder];
        } else if (holder->gl || !content.contents || holder->serial != it->texture_serial ||
                   holder->version != it->texture_version) {
            CGImageRef image = [self imageFor:it];
            if (image) content.contents = (__bridge id)image;
            holder->serial = it->texture_serial;
            holder->version = it->texture_version;
            holder->gl = 0;
        } else {
            [self imageFor:it];  // keep the shared image alive
        }
        // Holder = the clip rect in screen pixels (or the whole screen).
        CGRect clip = it->clipped
            ? CGRectMake(it->clip[0], it->clip[1], it->clip[2] - it->clip[0], it->clip[3] - it->clip[1])
            : screen;
        BOOL fresh = !holder->placed;
        holder->placed = YES;
        if (fresh || !CGRectEqualToRect(clip, holder->clip)) {
            holder.frame = clip;
            holder->clip = clip;
        }
        if (fresh || holder.masksToBounds != (it->clipped ? YES : NO))
            holder.masksToBounds = it->clipped ? YES : NO;
        if (fresh || holder->z != i) { holder.zPosition = i; holder->z = i; }
        if (fresh || holder->opacity != it->opacity) {
            holder.opacity = it->opacity;
            holder->opacity = it->opacity;
        }
        // Content = the texture, mapped by the engine's affine, relative to the holder.
        // A GL surface is stretched over the layer (Android draws it as the
        // layer's quad), and its rows run bottom-up: flip it upright first.
        int bw = gl ? it->layer_w : it->tex_w, bh = gl ? it->layer_h : it->tex_h;
        CGRect bounds = CGRectMake(0, 0, bw, bh);
        if (fresh || !CGRectEqualToRect(bounds, holder->bounds)) {
            content.bounds = bounds;
            holder->bounds = bounds;
        }
        CGAffineTransform m = CGAffineTransformMake(it->a, it->b, it->c, it->d,
                                                    it->tx - clip.origin.x, it->ty - clip.origin.y);
        if (gl) m = CGAffineTransformConcat(CGAffineTransformMake(1, 0, 0, -1, 0, bh), m);
        if (fresh || !CGAffineTransformEqualToTransform(m, holder->m)) {
            content.affineTransform = m;
            holder->m = m;
        }
        // Axis-aligned at scale 1 reads like the software path's nearest texel.
        BOOL exact = !gl && fabsf(it->b) < 1e-4f && fabsf(it->c) < 1e-4f &&
                     fabsf(it->a - 1) < 1e-4f && fabsf(it->d - 1) < 1e-4f;
        if (fresh || exact != holder->exact) {
            content.magnificationFilter = exact ? kCAFilterNearest : kCAFilterLinear;
            content.minificationFilter = exact ? kCAFilterNearest : kCAFilterLinear;
            holder->exact = exact;
        }
    }
    NSMutableArray<NSNumber *> *gone = nil;
    for (NSNumber *key in self.holders) {
        if (self.holders[key]->seen == gen) continue;
        if (!gone) gone = [NSMutableArray array];
        [gone addObject:key];
    }
    for (NSNumber *key in gone) {
        [self.holders[key] removeFromSuperlayer];
        [self.holders removeObjectForKey:key];
    }
    if (self.images.count > self.holders.count + 16) {
        NSMutableArray<NSNumber *> *stale = [NSMutableArray array];
        for (NSNumber *key in self.images)
            if (self.images[key]->seen != gen) [stale addObject:key];
        [self.images removeObjectsForKeys:stale];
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
