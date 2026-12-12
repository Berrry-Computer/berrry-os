#import "PhotosProvider.h"
#import <Photos/Photos.h>
#import <UIKit/UIKit.h>

@interface BerrryPhotosProvider ()
@property(nonatomic,strong) dispatch_queue_t queue;
@property(nonatomic,copy) NSString *cache;
@end

static NSString *statusName(PHAuthorizationStatus s) {
    switch (s) {
        case PHAuthorizationStatusAuthorized: return @"authorized";
        case PHAuthorizationStatusLimited: return @"limited";
        case PHAuthorizationStatusDenied: return @"denied";
        case PHAuthorizationStatusRestricted: return @"restricted";
        default: return @"notDetermined";
    }
}
static BOOL readable(PHAuthorizationStatus s) {
    return s == PHAuthorizationStatusAuthorized || s == PHAuthorizationStatusLimited;
}
// Local identifiers look like "UUID/L0/001": a file name keeps [A-Za-z0-9-].
static NSString *fileKey(NSString *identifier) {
    NSMutableString *out = [NSMutableString string];
    for (NSUInteger i = 0; i < identifier.length; i++) {
        unichar c = [identifier characterAtIndex:i];
        if ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '-') [out appendFormat:@"%C", c];
        else [out appendString:@"_"];
    }
    return out;
}
static NSInteger intArg(NSArray *args, NSUInteger i, NSInteger fallback, NSInteger lo, NSInteger hi) {
    id v = args.count > i ? args[i] : nil;
    NSInteger n = [v isKindOfClass:NSNumber.class] ? [v integerValue] : fallback;
    return MAX(lo, MIN(hi, n));
}
static NSString *stringArg(NSArray *args, NSUInteger i) {
    id v = args.count > i ? args[i] : nil;
    return [v isKindOfClass:NSString.class] ? v : @"";
}

@implementation BerrryPhotosProvider
- (instancetype)init {
    if ((self = [super init])) {
        _queue = dispatch_queue_create("com.berrry.photos", DISPATCH_QUEUE_SERIAL);
        NSString *caches = NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES).firstObject;
        _cache = [caches stringByAppendingPathComponent:@"berrry-photos"];
        [NSFileManager.defaultManager createDirectoryAtPath:_cache withIntermediateDirectories:YES attributes:nil error:nil];
    }
    return self;
}
- (NSString *)status {
    return statusName([PHPhotoLibrary authorizationStatusForAccessLevel:PHAccessLevelReadWrite]);
}
- (PHFetchOptions *)imagesNewestFirst {
    PHFetchOptions *options = [PHFetchOptions new];
    options.predicate = [NSPredicate predicateWithFormat:@"mediaType == %d", PHAssetMediaTypeImage];
    options.sortDescriptors = @[[NSSortDescriptor sortDescriptorWithKey:@"creationDate" ascending:NO]];
    return options;
}
- (PHFetchResult<PHAsset *> *)assetsIn:(NSString *)album {
    if (!album.length || [album isEqual:@"recents"])
        return [PHAsset fetchAssetsWithOptions:[self imagesNewestFirst]];
    PHAssetCollection *collection = [PHAssetCollection fetchAssetCollectionsWithLocalIdentifiers:@[album] options:nil].firstObject;
    return collection ? [PHAsset fetchAssetsInAssetCollection:collection options:[self imagesNewestFirst]] : nil;
}
- (NSArray *)albums {
    NSMutableArray *rows = [NSMutableArray array];
    [rows addObject:@{@"id":@"recents", @"title":@"Recents", @"count":@([PHAsset fetchAssetsWithOptions:[self imagesNewestFirst]].count), @"kind":@"smart"}];
    NSArray *smart = @[@(PHAssetCollectionSubtypeSmartAlbumFavorites), @(PHAssetCollectionSubtypeSmartAlbumScreenshots),
                       @(PHAssetCollectionSubtypeSmartAlbumSelfPortraits), @(PHAssetCollectionSubtypeSmartAlbumLivePhotos),
                       @(PHAssetCollectionSubtypeSmartAlbumPanoramas)];
    for (NSNumber *subtype in smart) {
        PHAssetCollection *c = [PHAssetCollection fetchAssetCollectionsWithType:PHAssetCollectionTypeSmartAlbum
            subtype:subtype.integerValue options:nil].firstObject;
        if (!c) continue;
        NSUInteger n = [PHAsset fetchAssetsInAssetCollection:c options:[self imagesNewestFirst]].count;
        if (n) [rows addObject:@{@"id":c.localIdentifier, @"title":c.localizedTitle ?: @"Album", @"count":@(n), @"kind":@"smart"}];
    }
    PHFetchResult<PHAssetCollection *> *user = [PHAssetCollection fetchAssetCollectionsWithType:PHAssetCollectionTypeAlbum
        subtype:PHAssetCollectionSubtypeAny options:nil];
    for (PHAssetCollection *c in user) {
        NSUInteger n = [PHAsset fetchAssetsInAssetCollection:c options:[self imagesNewestFirst]].count;
        [rows addObject:@{@"id":c.localIdentifier, @"title":c.localizedTitle ?: @"Album", @"count":@(n), @"kind":@"user"}];
    }
    return rows;
}
- (NSDictionary *)assets:(NSString *)album offset:(NSInteger)offset limit:(NSInteger)limit {
    PHFetchResult<PHAsset *> *all = [self assetsIn:album];
    if (!all) return nil;
    NSMutableArray *items = [NSMutableArray array];
    NSInteger end = MIN((NSInteger)all.count, offset + limit);
    for (NSInteger i = offset; i < end; i++) {
        PHAsset *a = all[i];
        [items addObject:@{@"id":a.localIdentifier, @"ts":@(floor(a.creationDate.timeIntervalSince1970 * 1000)),
                           @"w":@(a.pixelWidth), @"h":@(a.pixelHeight)}];
    }
    return @{@"total":@(all.count), @"offset":@(offset), @"items":items};
}
// One JPEG of the asset at most px on its long side (cover = fill a px square).
- (NSString *)jpeg:(PHAsset *)asset px:(NSInteger)px cover:(BOOL)cover {
    NSString *path = [self.cache stringByAppendingPathComponent:[NSString stringWithFormat:@"%@%ld-%@-%lld.jpg",
        cover ? @"t" : @"f", (long)px, fileKey(asset.localIdentifier), (long long)asset.modificationDate.timeIntervalSince1970]];
    if ([NSFileManager.defaultManager fileExistsAtPath:path]) return path;
    PHImageRequestOptions *options = [PHImageRequestOptions new];
    options.synchronous = YES;
    options.networkAccessAllowed = YES;   // iCloud Photos: fetch the original
    options.deliveryMode = PHImageRequestOptionsDeliveryModeHighQualityFormat;
    options.resizeMode = PHImageRequestOptionsResizeModeExact;
    __block UIImage *image = nil;
    [PHImageManager.defaultManager requestImageForAsset:asset targetSize:CGSizeMake(px, px)
        contentMode:cover ? PHImageContentModeAspectFill : PHImageContentModeAspectFit
        options:options resultHandler:^(UIImage *result, NSDictionary *info) { if (result) image = result; }];
    NSData *data = image ? UIImageJPEGRepresentation(image, cover ? 0.8 : 0.9) : nil;
    if (!data || ![data writeToFile:path atomically:YES]) return nil;
    return path;
}
- (PHAsset *)asset:(NSString *)identifier {
    return identifier.length ? [PHAsset fetchAssetsWithLocalIdentifiers:@[identifier] options:nil].firstObject : nil;
}
// The original file (HEIC, JPEG, PNG, RAW...) under its own name in dir.
- (NSString *)export:(PHAsset *)asset into:(NSString *)dir error:(NSError **)error {
    PHAssetResource *resource = nil;
    for (PHAssetResource *r in [PHAssetResource assetResourcesForAsset:asset])
        if (r.type == PHAssetResourceTypePhoto || r.type == PHAssetResourceTypeFullSizePhoto) { resource = r; if (r.type == PHAssetResourceTypeFullSizePhoto) break; }
    if (!resource) return nil;
    if (![NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:error]) return nil;
    NSString *name = resource.originalFilename.lastPathComponent.length ? resource.originalFilename.lastPathComponent : @"photo.jpg";
    NSString *path = [dir stringByAppendingPathComponent:name];
    for (int i = 2; [NSFileManager.defaultManager fileExistsAtPath:path]; i++)
        path = [dir stringByAppendingPathComponent:[NSString stringWithFormat:@"%@-%d.%@", name.stringByDeletingPathExtension, i, name.pathExtension]];
    PHAssetResourceRequestOptions *options = [PHAssetResourceRequestOptions new];
    options.networkAccessAllowed = YES;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block NSError *failure = nil;
    [PHAssetResourceManager.defaultManager writeDataForAssetResource:resource toFile:[NSURL fileURLWithPath:path]
        options:options completionHandler:^(NSError *e) { failure = e; dispatch_semaphore_signal(done); }];
    dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 120 * NSEC_PER_SEC));
    if (failure) { if (error) *error = failure; return nil; }
    return path;
}
- (void)request:(NSString *)method arguments:(NSArray *)args completion:(void (^)(NSDictionary *))completion {
    if ([method isEqual:@"request"]) {
        [PHPhotoLibrary requestAuthorizationForAccessLevel:PHAccessLevelReadWrite handler:^(PHAuthorizationStatus s) {
            completion(@{@"data":statusName(s)});
        }];
        return;
    }
    if ([method isEqual:@"save"]) {
        NSString *path = stringArg(args, 0);
        if (!path.isAbsolutePath || ![NSFileManager.defaultManager fileExistsAtPath:path]) { completion(@{@"error":@"No such image"}); return; }
        // Saving needs add access only; full access includes it.
        [PHPhotoLibrary requestAuthorizationForAccessLevel:PHAccessLevelAddOnly handler:^(PHAuthorizationStatus s) {
            if (s != PHAuthorizationStatusAuthorized && s != PHAuthorizationStatusLimited) { completion(@{@"error":@"Photos access denied"}); return; }
            __block NSString *identifier = nil;
            [PHPhotoLibrary.sharedPhotoLibrary performChanges:^{
                PHAssetChangeRequest *r = [PHAssetChangeRequest creationRequestForAssetFromImageAtFileURL:[NSURL fileURLWithPath:path]];
                identifier = r.placeholderForCreatedAsset.localIdentifier;
            } completionHandler:^(BOOL ok, NSError *error) {
                completion(ok ? @{@"data":@{@"id":identifier ?: @""}} : @{@"error":error.localizedDescription ?: @"Save failed"});
            }];
        }];
        return;
    }
    if (!readable([PHPhotoLibrary authorizationStatusForAccessLevel:PHAccessLevelReadWrite])) {
        completion(@{@"error":@"Photos access not granted"}); return;
    }
    dispatch_async(self.queue, ^{
        @autoreleasepool {
            if ([method isEqual:@"albums"]) { completion(@{@"data":[self albums]}); return; }
            if ([method isEqual:@"assets"]) {
                NSDictionary *page = [self assets:stringArg(args, 0) offset:intArg(args, 1, 0, 0, NSIntegerMax)
                                            limit:intArg(args, 2, 60, 1, 500)];
                completion(page ? @{@"data":page} : @{@"error":@"No such album"}); return;
            }
            if ([method isEqual:@"thumbs"] || [method isEqual:@"image"]) {
                BOOL thumbs = [method isEqual:@"thumbs"];
                NSArray *ids = thumbs ? (args.count && [args[0] isKindOfClass:NSArray.class] ? args[0] : @[]) : @[stringArg(args, 0)];
                NSInteger px = intArg(args, 1, thumbs ? 256 : 2048, 32, 4096);
                NSMutableDictionary *paths = [NSMutableDictionary dictionary];
                PHFetchResult<PHAsset *> *found = [PHAsset fetchAssetsWithLocalIdentifiers:[ids subarrayWithRange:NSMakeRange(0, MIN(ids.count, (NSUInteger)120))] options:nil];
                for (PHAsset *a in found) {
                    @autoreleasepool {
                        NSString *p = [self jpeg:a px:px cover:thumbs];
                        if (p) paths[a.localIdentifier] = p;
                    }
                }
                if (thumbs) completion(@{@"data":paths});
                else completion(paths.count ? @{@"data":paths.allValues.firstObject} : @{@"error":@"Image unavailable"});
                return;
            }
            if ([method isEqual:@"export"]) {
                PHAsset *a = [self asset:stringArg(args, 0)];
                NSString *dir = stringArg(args, 1);
                if (!a || !dir.isAbsolutePath) { completion(@{@"error":@"Bad export request"}); return; }
                NSError *error = nil;
                NSString *path = [self export:a into:dir error:&error];
                completion(path ? @{@"data":path} : @{@"error":error.localizedDescription ?: @"Export failed"});
                return;
            }
            completion(@{@"error":@"Unsupported photos request"});
        }
    });
}
@end
