#import "OpenIn.h"
#import "VirtualPaths.h"   // BerrryUserHome
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

void berrry_native_changed(void);

static NSString *documentsPath(void) {
    return [NSFileManager.defaultManager URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject.path;
}
static NSString *supportPath(void) {
    NSString *s = [NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject
        stringByAppendingPathComponent:@"berrry"];
    [NSFileManager.defaultManager createDirectoryAtPath:s withIntermediateDirectories:YES attributes:nil error:nil];
    return s;
}
// A name safe as one path component (symlink, inbox file).
static NSString *safeName(NSString *name) {
    NSString *n = [[name componentsSeparatedByCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"/:\\\0"]]
        componentsJoinedByString:@"_"];
    n = [n stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (!n.length || [n isEqual:@"."] || [n isEqual:@".."]) n = @"item";
    return n.length > 120 ? [n substringToIndex:120] : n;
}
static NSString *manifestName(void) { return @"manifest.json"; }
static long long nowMs(void) { return (long long)(NSDate.date.timeIntervalSince1970 * 1000); }

#pragma mark - Folders

@interface BerrryFolders ()
@property(nonatomic,strong) NSMutableArray<NSMutableDictionary *> *entries;   // {id, name, kind, bookmark(NSData)}
@property(nonatomic,strong) NSMutableDictionary<NSString *, NSURL *> *open;    // id -> URL being accessed
@property(nonatomic,strong) NSMutableDictionary<NSString *, NSNumber *> *stale;
@property(nonatomic,strong) NSDictionary *pickStatus;
@end

@implementation BerrryFolders
+ (instancetype)shared {
    static BerrryFolders *shared;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ shared = [BerrryFolders new]; });
    return shared;
}
- (instancetype)init {
    if ((self = [super init])) {
        _entries = [NSMutableArray array];
        _open = [NSMutableDictionary dictionary];
        _stale = [NSMutableDictionary dictionary];
        _pickStatus = @{@"state":@"idle"};
    }
    return self;
}
- (NSString *)storePath { return [supportPath() stringByAppendingPathComponent:@"folders.json"]; }
- (NSString *)linkDir { return [BerrryUserHome() stringByAppendingPathComponent:@"folders"]; }
- (void)save {
    NSMutableArray *rows = [NSMutableArray array];
    for (NSDictionary *e in self.entries)
        [rows addObject:@{@"id":e[@"id"], @"name":e[@"name"], @"kind":e[@"kind"] ?: @"folder",
                          @"bookmark":[e[@"bookmark"] base64EncodedStringWithOptions:0]}];
    NSData *data = [NSJSONSerialization dataWithJSONObject:rows options:NSJSONWritingPrettyPrinted error:nil];
    [data writeToFile:self.storePath options:NSDataWritingAtomic | NSDataWritingFileProtectionCompleteUntilFirstUserAuthentication error:nil];
}
- (NSString *)linkPath:(NSDictionary *)e { return [self.linkDir stringByAppendingPathComponent:e[@"link"] ?: safeName(e[@"name"])]; }
// Resolve one bookmark, start access, refresh it when stale, (re)make its link.
- (void)activate:(NSMutableDictionary *)e {
    BOOL isStale = NO;
    NSError *error = nil;
    NSURL *url = [NSURL URLByResolvingBookmarkData:e[@"bookmark"] options:0 relativeToURL:nil bookmarkDataIsStale:&isStale error:&error];
    if (!url) { self.stale[e[@"id"]] = @YES; return; }
    if (!self.open[e[@"id"]]) {
        if (![url startAccessingSecurityScopedResource]) NSLog(@"Berrry folders: no access to %@", url.path);
        self.open[e[@"id"]] = url;
    }
    if (isStale) {
        NSData *fresh = [url bookmarkDataWithOptions:0 includingResourceValuesForKeys:nil relativeToURL:nil error:nil];
        if (fresh) { e[@"bookmark"] = fresh; [self save]; }
    }
    self.stale[e[@"id"]] = @NO;
    // $HOME/folders/<name>: a stable name for the shell and the agents.
    [NSFileManager.defaultManager createDirectoryAtPath:self.linkDir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *link = [self linkPath:e];
    NSString *current = [NSFileManager.defaultManager destinationOfSymbolicLinkAtPath:link error:nil];
    if (![current isEqual:url.path]) {
        [NSFileManager.defaultManager removeItemAtPath:link error:nil];
        [NSFileManager.defaultManager createSymbolicLinkAtPath:link withDestinationPath:url.path error:nil];
    }
}
- (void)restore {
    NSData *data = [NSData dataWithContentsOfFile:self.storePath];
    NSArray *rows = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    [self.entries removeAllObjects];
    NSMutableSet *links = [NSMutableSet set];
    for (NSDictionary *row in [rows isKindOfClass:NSArray.class] ? rows : @[]) {
        if (![row isKindOfClass:NSDictionary.class]) continue;
        NSData *bookmark = [[NSData alloc] initWithBase64EncodedString:row[@"bookmark"] ?: @"" options:0];
        if (!bookmark.length || ![row[@"id"] isKindOfClass:NSString.class]) continue;
        NSMutableDictionary *e = [@{@"id":row[@"id"], @"name":row[@"name"] ?: @"Folder", @"kind":row[@"kind"] ?: @"folder",
                                    @"bookmark":bookmark} mutableCopy];
        e[@"link"] = [self uniqueLink:safeName(e[@"name"]) taken:links];
        [self.entries addObject:e];
        [self activate:e];
    }
}
- (NSString *)uniqueLink:(NSString *)base taken:(NSMutableSet *)taken {
    NSString *name = base;
    for (int i = 2; [taken containsObject:name]; i++) name = [NSString stringWithFormat:@"%@-%d", base, i];
    [taken addObject:name];
    return name;
}
- (NSMutableSet *)takenLinks {
    NSMutableSet *s = [NSMutableSet set];
    for (NSDictionary *e in self.entries) if (e[@"link"]) [s addObject:e[@"link"]];
    return s;
}
- (NSArray<NSDictionary *> *)list {
    NSMutableArray *rows = [NSMutableArray array];
    for (NSDictionary *e in self.entries) {
        NSURL *url = self.open[e[@"id"]];
        BOOL isDir = NO;
        BOOL ok = url && [NSFileManager.defaultManager fileExistsAtPath:url.path isDirectory:&isDir];
        [rows addObject:@{@"id":e[@"id"], @"name":e[@"name"], @"kind":e[@"kind"] ?: @"folder",
                          @"path":url.path ?: @"", @"link":[self linkPath:e], @"ok":@(ok),
                          @"stale":self.stale[e[@"id"]] ?: @NO}];
    }
    return rows;
}
- (NSDictionary *)status { return self.pickStatus; }
- (NSString *)addURL:(NSURL *)url kind:(NSString *)kind {
    BOOL scoped = [url startAccessingSecurityScopedResource];
    NSError *error = nil;
    NSData *bookmark = [url bookmarkDataWithOptions:0 includingResourceValuesForKeys:nil relativeToURL:nil error:&error];
    if (scoped) [url stopAccessingSecurityScopedResource];
    if (!bookmark) { self.pickStatus = @{@"state":@"error", @"error":error.localizedDescription ?: @"Cannot keep this folder"}; return nil; }
    // Picking the same place again replaces its entry.
    for (NSMutableDictionary *e in self.entries.copy) {
        NSURL *open = self.open[e[@"id"]];
        if (open && [open.path isEqual:url.path]) [self remove:e[@"id"]];
    }
    NSString *name = url.lastPathComponent.length ? url.lastPathComponent : @"Folder";
    NSMutableDictionary *e = [@{@"id":NSUUID.UUID.UUIDString, @"name":name, @"kind":kind, @"bookmark":bookmark} mutableCopy];
    e[@"link"] = [self uniqueLink:safeName(name) taken:[self takenLinks]];
    [self.entries addObject:e];
    [self save];
    [self activate:e];
    return e[@"id"];
}
- (NSString *)keepFile:(NSURL *)url { return [self addURL:url kind:@"file"]; }
- (BOOL)pickFrom:(UIViewController *)presenter {
    if ([self.pickStatus[@"state"] isEqual:@"picking"]) return NO;
    if (!presenter || presenter.isBeingDismissed || presenter.presentedViewController) return NO;
    UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:@[UTTypeFolder] asCopy:NO];
    picker.delegate = self;
    picker.allowsMultipleSelection = NO;
    self.pickStatus = @{@"state":@"picking"};
    [presenter presentViewController:picker animated:YES completion:nil];
    picker.presentationController.delegate = self;
    return YES;
}
- (void)documentPicker:(UIDocumentPickerViewController *)controller didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
    NSURL *url = urls.firstObject;
    NSString *identifier = url ? [self addURL:url kind:@"folder"] : nil;
    if (identifier) {
        NSDictionary *row = nil;
        for (NSDictionary *r in [self list]) if ([r[@"id"] isEqual:identifier]) row = r;
        self.pickStatus = @{@"state":@"added", @"id":identifier, @"path":row[@"path"] ?: @"", @"name":row[@"name"] ?: @""};
    }
    berrry_native_changed();
}
- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller {
    self.pickStatus = @{@"state":@"cancelled"};
    berrry_native_changed();
}
- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
    if ([self.pickStatus[@"state"] isEqual:@"picking"]) [self documentPickerWasCancelled:nil];
}
- (BOOL)remove:(NSString *)identifier {
    for (NSMutableDictionary *e in self.entries.copy) {
        if (![e[@"id"] isEqual:identifier]) continue;
        NSURL *url = self.open[identifier];
        if (url) [url stopAccessingSecurityScopedResource];
        [self.open removeObjectForKey:identifier];
        [self.stale removeObjectForKey:identifier];
        NSString *link = [self linkPath:e];
        if ([NSFileManager.defaultManager destinationOfSymbolicLinkAtPath:link error:nil])
            [NSFileManager.defaultManager removeItemAtPath:link error:nil];
        [self.entries removeObject:e];
        [self save];
        return YES;
    }
    return NO;
}
@end

#pragma mark - Inbox

@implementation BerrryInbox
+ (NSString *)directory {
    NSString *d = [documentsPath() stringByAppendingPathComponent:@"data/inbox"];
    [NSFileManager.defaultManager createDirectoryAtPath:d withIntermediateDirectories:YES attributes:nil error:nil];
    return d;
}
+ (NSString *)newEntryId {
    NSDateFormatter *f = [NSDateFormatter new];
    f.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    f.dateFormat = @"yyyyMMdd-HHmmss";
    return [NSString stringWithFormat:@"%@-%@", [f stringFromDate:NSDate.date], [NSUUID.UUID.UUIDString substringToIndex:6].lowercaseString];
}
+ (BOOL)writeManifest:(NSDictionary *)m to:(NSString *)dir {
    NSData *data = [NSJSONSerialization dataWithJSONObject:m options:NSJSONWritingPrettyPrinted error:nil];
    return [data writeToFile:[dir stringByAppendingPathComponent:@"manifest.json"] atomically:YES];
}
+ (NSString *)importURL:(NSURL *)url inPlace:(BOOL)inPlace {
    if (!url.isFileURL) return nil;
    NSString *entryId = [self newEntryId];
    NSString *dir = [[self directory] stringByAppendingPathComponent:entryId];
    if (![NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil]) return nil;
    NSString *name = safeName(url.lastPathComponent);
    NSMutableDictionary *item = [@{@"kind":@"file", @"name":name} mutableCopy];
    BOOL scoped = [url startAccessingSecurityScopedResource];
    if (inPlace) {
        // Keep the original: edits land in the other app's file.
        [[BerrryFolders shared] keepFile:url];
        item[@"path"] = url.path;
        item[@"inPlace"] = @YES;
    } else {
        __block BOOL copied = NO;
        NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
        [coordinator coordinateReadingItemAtURL:url options:NSFileCoordinatorReadingWithoutChanges error:nil byAccessor:^(NSURL *u) {
            copied = [NSFileManager.defaultManager copyItemAtURL:u toURL:[NSURL fileURLWithPath:[dir stringByAppendingPathComponent:name]] error:nil];
        }];
        // The system's Documents/Inbox copy (no in-place support) is ours to remove.
        NSString *systemInbox = [documentsPath() stringByAppendingPathComponent:@"Inbox"];
        if ([url.path.stringByResolvingSymlinksInPath hasPrefix:systemInbox.stringByResolvingSymlinksInPath])
            [NSFileManager.defaultManager removeItemAtURL:url error:nil];
        if (!copied) { if (scoped) [url stopAccessingSecurityScopedResource]; [NSFileManager.defaultManager removeItemAtPath:dir error:nil]; return nil; }
        item[@"file"] = name;
    }
    if (scoped && !inPlace) [url stopAccessingSecurityScopedResource];
    [self writeManifest:@{@"v":@1, @"id":entryId, @"ts":@(nowMs()), @"source":@"open", @"status":@"new", @"items":@[item]} to:dir];
    return entryId;
}
// The extension's fallback without the app group: one entry on the team-only
// named pasteboard (ShareViewController.m, pasteboardHandOff).
+ (NSInteger)collectPasteboard {
    UIPasteboard *board = [UIPasteboard pasteboardWithName:BERRRY_PASTEBOARD create:NO];
    NSArray<NSDictionary *> *items = board.items;
    if (!items.count) return 0;
    board.items = @[];
    NSData *manifestData = items[0][@"com.berrry.inbox.manifest"];
    NSMutableDictionary *m = manifestData ? [[NSJSONSerialization JSONObjectWithData:manifestData options:NSJSONReadingMutableContainers error:nil] mutableCopy] : nil;
    if (![m isKindOfClass:NSDictionary.class] || ![m[@"items"] isKindOfClass:NSArray.class]) return 0;
    NSString *entryId = [m[@"id"] isKindOfClass:NSString.class] ? safeName(m[@"id"]) : [self newEntryId];
    NSString *dir = [[self directory] stringByAppendingPathComponent:entryId];
    if ([NSFileManager.defaultManager fileExistsAtPath:dir]) return 0;
    [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
    NSUInteger next = 1;
    for (NSDictionary *item in m[@"items"]) {
        if (![item isKindOfClass:NSDictionary.class] || ![item[@"file"] isKindOfClass:NSString.class]) continue;
        NSData *bytes = next < items.count ? items[next][@"com.berrry.inbox.file"] : nil;
        next++;
        [bytes ?: [NSData data] writeToFile:[dir stringByAppendingPathComponent:safeName(item[@"file"])] atomically:YES];
    }
    [self writeManifest:m to:dir];
    return 1;
}
+ (NSInteger)collect {
    NSInteger moved = [self collectPasteboard];
    NSURL *group = [NSFileManager.defaultManager containerURLForSecurityApplicationGroupIdentifier:BERRRY_APP_GROUP];
    if (!group) return moved;
    NSString *from = [group.path stringByAppendingPathComponent:@"inbox"];
    for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:from error:nil] ?: @[]) {
        if ([name hasPrefix:@"."]) continue;   // .tmp-<id>: the extension is still writing
        NSString *src = [from stringByAppendingPathComponent:name];
        // The extension writes manifest.json last: no manifest = still writing.
        if (![NSFileManager.defaultManager fileExistsAtPath:[src stringByAppendingPathComponent:manifestName()]]) continue;
        NSString *dst = [[self directory] stringByAppendingPathComponent:safeName(name)];
        if ([NSFileManager.defaultManager fileExistsAtPath:dst]) dst = [dst stringByAppendingFormat:@"-%@", [NSUUID.UUID.UUIDString substringToIndex:4]];
        if ([NSFileManager.defaultManager moveItemAtPath:src toPath:dst error:nil]) moved++;
    }
    return moved;
}
+ (NSInteger)pending {
    NSInteger n = 0;
    NSString *dir = [self directory];
    for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:dir error:nil] ?: @[]) {
        NSData *data = [NSData dataWithContentsOfFile:[[dir stringByAppendingPathComponent:name] stringByAppendingPathComponent:manifestName()]];
        NSDictionary *m = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        if ([m isKindOfClass:NSDictionary.class] && [m[@"status"] isEqual:@"new"]) n++;
    }
    return n;
}
@end
