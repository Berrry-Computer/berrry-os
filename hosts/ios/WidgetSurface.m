#import "WidgetSurface.h"
#import "OpenIn.h"
#import <UIKit/UIKit.h>

extern int BerrrySurfaceRenderSpec(NSString *spec, int w, int h, double scale, NSString *png, NSString *box);

static NSString *surfacesDir(void) {
    NSURL *group = [NSFileManager.defaultManager containerURLForSecurityApplicationGroupIdentifier:BERRRY_APP_GROUP];
    return group ? [group.path stringByAppendingPathComponent:@"surfaces"] : nil;
}

static id readJSON(NSString *path) {
    NSData *data = [NSData dataWithContentsOfFile:path];
    return data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
}

static BOOL writeJSON(id object, NSString *path) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:object options:0 error:NULL];
    return data && [data writeToFile:path atomically:YES];
}

// The tree the app runs (Documents/berry-os/os), else the bundled copy.
static NSString *catalogSource(void) {
    NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    NSString *tree = [documents stringByAppendingPathComponent:@"berry-os/os/surfaces.json"];
    if ([NSFileManager.defaultManager isReadableFileAtPath:tree]) return tree;
    return [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"widgets/surfaces.json"];
}

// Point sizes until the extension reports the real ones (wanted.json): the
// iPhone widget sizes by screen width, a mid iPad's otherwise.
static CGSize fallbackSize(NSString *family) {
    CGSize screen = UIScreen.mainScreen.bounds.size;
    CGFloat width = MIN(screen.width, screen.height);
    CGFloat s = 170, m = 364, l = 382;
    if (width <= 320) s = 141, m = 292, l = 311;
    else if (width <= 375) s = 155, m = 329, l = 345;
    else if (width <= 393) s = 158, m = 338, l = 354;
    else if (width <= 414) s = 169, m = 360, l = 379;
    if (UIDevice.currentDevice.userInterfaceIdiom == UIUserInterfaceIdiomPad) s = 155, m = 342, l = 342;
    if ([family isEqual:@"small"]) return CGSizeMake(s, s);
    if ([family isEqual:@"medium"]) return CGSizeMake(m, s);
    if ([family isEqual:@"extraLarge"]) return CGSizeMake(m * 2 + 20, l);
    return CGSizeMake(m, l);
}

static NSString *safeName(NSString *spec) {
    NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:
        @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._@+-"];
    NSMutableString *out = [NSMutableString string];
    for (NSUInteger i = 0; i < spec.length; i++) {
        unichar c = [spec characterAtIndex:i];
        [out appendString:[allowed characterIsMember:c] ? [NSString stringWithCharacters:&c length:1] : @"_"];
    }
    return out;
}

// The last frame's zones from a --dump-zones log, in pixels.
static NSArray *zonesFromLog(NSString *log) {
    NSString *text = [NSString stringWithContentsOfFile:log encoding:NSUTF8StringEncoding error:NULL];
    NSMutableArray *zones = [NSMutableArray array];
    NSRegularExpression *pattern = [NSRegularExpression regularExpressionWithPattern:
        @"^zone id=(\\S+) rect=(-?\\d+),(-?\\d+),(\\d+),(\\d+)" options:0 error:NULL];
    for (NSString *line in [text componentsSeparatedByString:@"\n"]) {
        if ([line hasPrefix:@"zones="]) [zones removeAllObjects];
        NSTextCheckingResult *m = [pattern firstMatchInString:line options:0 range:NSMakeRange(0, line.length)];
        if (!m) continue;
        NSString *(^g)(NSUInteger) = ^(NSUInteger i) { return [line substringWithRange:[m rangeAtIndex:i]]; };
        [zones addObject:@{@"id": g(1), @"x": @(g(2).intValue), @"y": @(g(3).intValue),
                           @"w": @(g(4).intValue), @"h": @(g(5).intValue)}];
    }
    return zones;
}

static void renderAll(NSString *reason) {
    NSString *dir = surfacesDir();
    if (!dir) { NSLog(@"[surface] no app group container: widgets get no pictures"); return; }
    NSFileManager *files = NSFileManager.defaultManager;
    [files createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:NULL];
    NSArray *catalog = readJSON(catalogSource());
    if (![catalog isKindOfClass:NSArray.class]) catalog = @[];
    writeJSON(catalog, [dir stringByAppendingPathComponent:@"catalog.json"]);

    NSMutableDictionary *jobs = [NSMutableDictionary dictionary];
    NSDictionary *wanted = readJSON([dir stringByAppendingPathComponent:@"wanted.json"]);
    if ([wanted isKindOfClass:NSDictionary.class]) [jobs addEntriesFromDictionary:wanted];
    // Every catalog widget at every size, so one picked in Edit Widget has a
    // picture right away; sizes the widget reported (wanted.json) win.
    BOOL pad = UIDevice.currentDevice.userInterfaceIdiom == UIUserInterfaceIdiomPad;
    for (NSDictionary *item in catalog) {
        NSString *spec = [item isKindOfClass:NSDictionary.class] ? item[@"spec"] : nil;
        if (![spec isKindOfClass:NSString.class]) continue;
        for (NSString *family in pad ? @[@"small", @"medium", @"large", @"extraLarge"] : @[@"small", @"medium", @"large"]) {
            NSString *key = [NSString stringWithFormat:@"%@|%@", spec, family];
            if (!jobs[key]) jobs[key] = @[];
        }
    }
    double scale = UIScreen.mainScreen.scale;
    NSString *box = [NSTemporaryDirectory() stringByAppendingPathComponent:@"surface-render"];
    int done = 0, failed = 0;
    CFAbsoluteTime started = CFAbsoluteTimeGetCurrent();
    for (NSString *key in jobs) {
        NSArray *parts = [key componentsSeparatedByString:@"|"];
        if (parts.count != 2) continue;
        NSString *spec = parts[0], *family = parts[1];
        NSArray *size = jobs[key];
        CGSize points = [size isKindOfClass:NSArray.class] && size.count == 2 && [size[0] doubleValue] > 20
            ? CGSizeMake([size[0] doubleValue], [size[1] doubleValue]) : fallbackSize(family);
        int w = (int)lround(points.width * scale), h = (int)lround(points.height * scale);
        NSString *base = [dir stringByAppendingPathComponent:[NSString stringWithFormat:@"%@-%@", safeName(spec), family]];
        NSString *png = [base stringByAppendingString:@".tmp.png"];
        int rc = BerrrySurfaceRenderSpec(spec, w, h, scale, png, box);
        if (rc) { failed++; NSLog(@"[surface] %@ %@ %dx%d failed (%d)", spec, family, w, h, rc); continue; }
        NSDictionary *meta = @{@"spec": spec, @"family": family, @"w": @(w), @"h": @(h), @"scale": @(scale),
                               @"zones": zonesFromLog([box stringByAppendingPathComponent:@"runner.log"]),
                               @"at": @((long long)(NSDate.date.timeIntervalSince1970 * 1000))};
        [files removeItemAtPath:[base stringByAppendingString:@".png"] error:NULL];
        [files moveItemAtPath:png toPath:[base stringByAppendingString:@".png"] error:NULL];
        writeJSON(meta, [base stringByAppendingString:@".json"]);
        done++;
    }
    [files removeItemAtPath:box error:NULL];
    NSLog(@"[surface] %@: %d rendered, %d failed in %.0f ms", reason, done, failed,
          (CFAbsoluteTimeGetCurrent() - started) * 1000);
    // WidgetKit's reload is Swift-only: WidgetReload.swift.
    Class reload = NSClassFromString(@"BerrryWidgetReload");
    SEL all = NSSelectorFromString(@"reloadAll");
    if ([reload respondsToSelector:all]) ((void (*)(id, SEL))[reload methodForSelector:all])(reload, all);
}

void BerrryWidgetSurfaceRefresh(NSString *reason) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    static int pending;   // on queue
    dispatch_once(&once, ^{ queue = dispatch_queue_create("berrry.surface", DISPATCH_QUEUE_SERIAL); });
    NSString *why = reason ?: @"refresh";
    dispatch_async(queue, ^{
        if (pending++) return;  // one queued pass covers every request made before it starts
        dispatch_async(queue, ^{
            pending = 0;
            UIBackgroundTaskIdentifier __block task = UIBackgroundTaskInvalid;
            dispatch_sync(dispatch_get_main_queue(), ^{
                task = [UIApplication.sharedApplication beginBackgroundTaskWithName:@"berrry.surface" expirationHandler:^{
                    [UIApplication.sharedApplication endBackgroundTask:task]; task = UIBackgroundTaskInvalid;
                }];
            });
            @autoreleasepool { renderAll(why); }
            dispatch_async(dispatch_get_main_queue(), ^{
                if (task != UIBackgroundTaskInvalid) [UIApplication.sharedApplication endBackgroundTask:task];
            });
        });
    });
}
