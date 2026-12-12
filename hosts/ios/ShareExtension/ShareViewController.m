/* "Berrry" in the system share sheet (Files, Photos, Safari, Notes...).
 *
 * Writes what was shared into the app group container as one inbox entry,
 * <group>/inbox/<id>/{files..., manifest.json} (manifest last: the app skips
 * entries without one), in the format app.openin@full reads:
 *   {v:1, id, ts, source:"share", status:"new",
 *    items:[{kind:"file", name, file} | {kind:"url", url, title} | {kind:"text", text, file}]}
 * `file` is relative to the entry directory. The app moves the entry into
 * Documents/data/inbox (OpenIn.m, BerrryInbox collect) when it next comes to
 * the foreground and opens the chooser.
 *
 * Without the app group (a build signed before the group was registered for
 * the team: scripts/build-ios.sh BERRRY_APP_GROUP=0) the same entry travels
 * on the team-only named pasteboard BERRRY_PASTEBOARD instead: item 0 is the
 * manifest, then one item per `file`, in order (OpenIn.m reads it back).
 * Capped at PASTEBOARD_MAX bytes; bigger files are left out of the hand-off.
 *
 * DIY build: the extension then opens berrry://app.openin@full itself, through
 * the UIApplication at the end of its responder chain. App Store review
 * rejects that, so BERRRY_STORE builds only say "Saved" and the person
 * switches to Berrry. */
#import <UIKit/UIKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

#define BERRRY_APP_GROUP @"group.com.berrry.os"
#define MAX_ITEMS 20
#define BERRRY_PASTEBOARD @"com.berrry.os.inbox"
#define PASTEBOARD_MAX (64 * 1024 * 1024)

@interface BerrryShareViewController : UIViewController
@property(nonatomic,strong) UILabel *label;
@end

static NSString *safeName(NSString *name) {
    NSString *n = [[name componentsSeparatedByCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"/:\\"]]
        componentsJoinedByString:@"_"];
    n = [n stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (!n.length || [n isEqual:@"."] || [n isEqual:@".."]) n = @"item";
    return n.length > 120 ? [n substringToIndex:120] : n;
}
// A name not yet used in dir.
static NSString *freeName(NSString *dir, NSString *name) {
    NSString *candidate = safeName(name);
    for (int i = 2; [NSFileManager.defaultManager fileExistsAtPath:[dir stringByAppendingPathComponent:candidate]]; i++)
        candidate = [NSString stringWithFormat:@"%@-%d%@%@", safeName(name).stringByDeletingPathExtension, i,
                     safeName(name).pathExtension.length ? @"." : @"", safeName(name).pathExtension];
    return candidate;
}

@implementation BerrryShareViewController
- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.systemBackgroundColor;
    UILabel *label = [UILabel new];
    label.text = @"Sending to Berrry…";
    label.font = [UIFont preferredFontForTextStyle:UIFontTextStyleHeadline];
    label.textAlignment = NSTextAlignmentCenter;
    label.numberOfLines = 0;
    label.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:label];
    [NSLayoutConstraint activateConstraints:@[
        [label.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [label.centerYAnchor constraintEqualToAnchor:self.view.centerYAnchor],
        [label.widthAnchor constraintLessThanOrEqualToAnchor:self.view.widthAnchor constant:-40]]];
    self.label = label;
}
- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
    static BOOL started;
    if (started) return;
    started = YES;
    [self collect];
}
- (void)finish:(NSString *)message openApp:(BOOL)open {
    dispatch_async(dispatch_get_main_queue(), ^{
        self.label.text = message;
#ifndef BERRRY_STORE
        if (open) [self openApp];
#endif
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)((open ? 0.4 : 1.2) * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            [self.extensionContext completeRequestReturningItems:@[] completionHandler:nil];
        });
    });
}
#ifndef BERRRY_STORE
- (void)openApp {
    NSURL *url = [NSURL URLWithString:@"berrry://app.openin@full"];
    SEL selector = NSSelectorFromString(@"openURL:options:completionHandler:");
    for (UIResponder *r = self; r; r = r.nextResponder) {
        if ([r isKindOfClass:NSClassFromString(@"UIApplication")] && [r respondsToSelector:selector]) {
            void (*open)(id, SEL, NSURL *, NSDictionary *, id) = (void *)[r methodForSelector:selector];
            open(r, selector, url, @{}, nil);
            return;
        }
    }
}
#endif
- (void)collect {
    NSURL *group = [NSFileManager.defaultManager containerURLForSecurityApplicationGroupIdentifier:BERRRY_APP_GROUP];
    // No group: stage in our own tmp and hand over on the named pasteboard.
    NSURL *base = group ?: [NSURL fileURLWithPath:NSTemporaryDirectory()];
    NSDateFormatter *f = [NSDateFormatter new];
    f.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    f.dateFormat = @"yyyyMMdd-HHmmss";
    NSString *entryId = [NSString stringWithFormat:@"%@-%@", [f stringFromDate:NSDate.date], [NSUUID.UUID.UUIDString substringToIndex:6].lowercaseString];
    // Staged under .tmp-<id>, renamed into inbox/ only when complete.
    NSString *inbox = [base.path stringByAppendingPathComponent:@"inbox"];
    NSString *dir = [inbox stringByAppendingPathComponent:[@".tmp-" stringByAppendingString:entryId]];
    [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];

    NSMutableArray *items = [NSMutableArray array];
    NSObject *lock = [NSObject new];
    dispatch_group_t pending = dispatch_group_create();
    NSUInteger count = 0;
    for (NSExtensionItem *extensionItem in self.extensionContext.inputItems) {
        NSString *title = extensionItem.attributedContentText.string;
        for (NSItemProvider *provider in extensionItem.attachments) {
            if (count++ >= MAX_ITEMS) break;
            dispatch_group_enter(pending);
            [self load:provider title:title into:dir done:^(NSDictionary *item) {
                if (item) @synchronized (lock) { [items addObject:item]; }
                dispatch_group_leave(pending);
            }];
        }
    }
    dispatch_group_notify(pending, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        if (!items.count) {
            [NSFileManager.defaultManager removeItemAtPath:dir error:nil];
            [self finish:@"Nothing Berrry can keep was shared." openApp:NO];
            return;
        }
        NSDictionary *manifest = @{@"v":@1, @"id":entryId, @"ts":@((long long)(NSDate.date.timeIntervalSince1970 * 1000)),
                                   @"source":@"share", @"status":@"new", @"items":items};
        NSData *data = [NSJSONSerialization dataWithJSONObject:manifest options:NSJSONWritingPrettyPrinted error:nil];
        BOOL moved;
        if (group) {
            [data writeToFile:[dir stringByAppendingPathComponent:@"manifest.json"] atomically:YES];
            moved = [NSFileManager.defaultManager moveItemAtPath:dir toPath:[inbox stringByAppendingPathComponent:entryId] error:nil];
        } else {
            moved = [self pasteboardHandOff:data items:items dir:dir];
            [NSFileManager.defaultManager removeItemAtPath:dir error:nil];
        }
#ifdef BERRRY_STORE
        [self finish:moved ? @"Saved. Open Berrry to continue." : @"Could not save." openApp:NO];
#else
        [self finish:moved ? @"Opening Berrry…" : @"Could not save." openApp:moved];
#endif
    });
}
- (BOOL)pasteboardHandOff:(NSData *)manifest items:(NSArray *)items dir:(NSString *)dir {
    UIPasteboard *board = [UIPasteboard pasteboardWithName:BERRRY_PASTEBOARD create:YES];
    if (!board) return NO;
    NSMutableArray *out = [NSMutableArray arrayWithObject:@{@"com.berrry.inbox.manifest": manifest}];
    NSUInteger total = manifest.length;
    for (NSDictionary *item in items) {
        if (!item[@"file"]) continue;
        NSData *bytes = [NSData dataWithContentsOfFile:[dir stringByAppendingPathComponent:item[@"file"]] options:NSDataReadingMappedIfSafe error:nil];
        if (!bytes || total + bytes.length > PASTEBOARD_MAX) bytes = [NSData data];   // too big: an empty file, named
        total += bytes.length;
        [out addObject:@{@"com.berrry.inbox.file": bytes}];
    }
    board.items = out;
    return YES;
}
- (void)copyFile:(NSURL *)url name:(NSString *)name into:(NSString *)dir done:(void (^)(NSDictionary *))done {
    if (!url) { done(nil); return; }
    NSString *file = freeName(dir, name.length ? name : url.lastPathComponent);
    BOOL scoped = [url startAccessingSecurityScopedResource];
    __block BOOL ok = NO;
    NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
    [coordinator coordinateReadingItemAtURL:url options:NSFileCoordinatorReadingWithoutChanges error:nil byAccessor:^(NSURL *u) {
        ok = [NSFileManager.defaultManager copyItemAtURL:u toURL:[NSURL fileURLWithPath:[dir stringByAppendingPathComponent:file]] error:nil];
    }];
    if (scoped) [url stopAccessingSecurityScopedResource];
    done(ok ? @{@"kind":@"file", @"name":file, @"file":file} : nil);
}
- (void)load:(NSItemProvider *)provider title:(NSString *)title into:(NSString *)dir done:(void (^)(NSDictionary *))done {
    NSString *suggested = provider.suggestedName;
    // A file (Files app): copy it whole.
    if ([provider hasItemConformingToTypeIdentifier:UTTypeFileURL.identifier]) {
        [provider loadItemForTypeIdentifier:UTTypeFileURL.identifier options:nil completionHandler:^(id item, NSError *error) {
            NSURL *url = [item isKindOfClass:NSURL.class] ? item : nil;
            [self copyFile:url name:url.lastPathComponent into:dir done:done];
        }];
        return;
    }
    // A web page or other link (Safari): keep the URL.
    if ([provider hasItemConformingToTypeIdentifier:UTTypeURL.identifier] &&
        ![provider hasItemConformingToTypeIdentifier:UTTypeImage.identifier]) {
        [provider loadItemForTypeIdentifier:UTTypeURL.identifier options:nil completionHandler:^(id item, NSError *error) {
            NSURL *url = [item isKindOfClass:NSURL.class] ? item : nil;
            if (url.isFileURL) { [self copyFile:url name:url.lastPathComponent into:dir done:done]; return; }
            done(url ? @{@"kind":@"url", @"url":url.absoluteString, @"title":title ?: @""} : nil);
        }];
        return;
    }
    // Plain text (Notes, a selection): the text, and a .txt the agent can read.
    if ([provider hasItemConformingToTypeIdentifier:UTTypePlainText.identifier] &&
        ![provider hasItemConformingToTypeIdentifier:UTTypeImage.identifier]) {
        [provider loadItemForTypeIdentifier:UTTypePlainText.identifier options:nil completionHandler:^(id item, NSError *error) {
            NSString *text = [item isKindOfClass:NSString.class] ? item
                : [item isKindOfClass:NSAttributedString.class] ? [item string]
                : [item isKindOfClass:NSData.class] ? [[NSString alloc] initWithData:item encoding:NSUTF8StringEncoding] : nil;
            if (!text) { done(nil); return; }
            NSString *file = freeName(dir, @"shared-text.txt");
            [text writeToFile:[dir stringByAppendingPathComponent:file] atomically:YES encoding:NSUTF8StringEncoding error:nil];
            done(@{@"kind":@"text", @"text":text.length > 4000 ? [text substringToIndex:4000] : text, @"file":file, @"name":file});
        }];
        return;
    }
    // Anything with a file form (an image from Photos, a PDF...): that file.
    NSString *type = nil;
    for (NSString *t in @[UTTypeImage.identifier, UTTypePDF.identifier, UTTypeMovie.identifier, UTTypeData.identifier, UTTypeItem.identifier])
        if ([provider hasItemConformingToTypeIdentifier:t]) { type = t; break; }
    if (!type) type = provider.registeredTypeIdentifiers.firstObject;
    if (!type) { done(nil); return; }
    [provider loadFileRepresentationForTypeIdentifier:type completionHandler:^(NSURL *url, NSError *error) {
        // The URL lives only for this call: copy before returning.
        NSString *name = suggested.length ? suggested : url.lastPathComponent;
        if (suggested.length && !suggested.pathExtension.length && url.pathExtension.length)
            name = [suggested stringByAppendingPathExtension:url.pathExtension];
        if (!url) { done(nil); return; }
        NSString *file = freeName(dir, name);
        BOOL ok = [NSFileManager.defaultManager copyItemAtURL:url toURL:[NSURL fileURLWithPath:[dir stringByAppendingPathComponent:file]] error:nil];
        done(ok ? @{@"kind":@"file", @"name":file, @"file":file} : nil);
    }];
}
@end
