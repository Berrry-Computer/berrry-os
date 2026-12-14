#import <AppKit/AppKit.h>
#import <IOKit/ps/IOPowerSources.h>
#import <IOKit/ps/IOPSKeys.h>
#import "MacServices.h"
#import "MacAgents.h"
#import "../ios/Runtime.h"

static NSString *user_home;
void BerrryMacSetUserHome(NSString *path) { user_home = [path copy]; }
static NSString *widget_root;
void BerrryMacSetWidgetRoot(NSString *path) { widget_root = [path copy]; }

/* Where a terminal tab starts: the window's project (Berrry Agent, --project),
 * else the checkout a dev build runs its widgets from (the widget root's
 * parent when that is a git work tree), else ~. */
static NSString *terminal_directory(void) {
    if (BerrryMacProject()) return BerrryMacProject();
    NSString *parent = widget_root.stringByDeletingLastPathComponent;
    if (parent.length && [NSFileManager.defaultManager fileExistsAtPath:[parent stringByAppendingPathComponent:@".git"]])
        return parent;
    return NSHomeDirectory();
}

/* env.apps: what is in the Applications folders. The url is the bundle
 * path; apps.open only opens a path the list would return. */
static NSArray<NSString *> *app_dirs(void) {
    return @[@"/Applications", @"/Applications/Utilities", @"/System/Applications",
             @"/System/Applications/Utilities", [NSHomeDirectory() stringByAppendingPathComponent:@"Applications"]];
}
static NSArray *apps_list(void) {
    NSMutableArray *out = [NSMutableArray array];
    NSMutableSet *seen = [NSMutableSet set];
    for (NSString *dir in app_dirs()) {
        for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:dir error:nil]) {
            if (![name.pathExtension isEqualToString:@"app"]) continue;
            NSString *label = name.stringByDeletingPathExtension;
            if ([seen containsObject:label]) continue;
            [seen addObject:label];
            [out addObject:@{@"label": label, @"url": [dir stringByAppendingPathComponent:name]}];
        }
    }
    [out sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
        return [a[@"label"] localizedCaseInsensitiveCompare:b[@"label"]];
    }];
    return out;
}
static BOOL apps_open(NSString *path) {
    if (![path isKindOfClass:NSString.class] || ![path.pathExtension isEqualToString:@"app"]) return NO;
    NSString *dir = path.stringByDeletingLastPathComponent;
    if (![app_dirs() containsObject:dir] || [path containsString:@"/../"]) return NO;
    NSURL *url = [NSURL fileURLWithPath:path];
    if (![NSFileManager.defaultManager fileExistsAtPath:path]) return NO;
    [NSWorkspace.sharedWorkspace openApplicationAtURL:url configuration:[NSWorkspaceOpenConfiguration configuration]
                                    completionHandler:nil];
    return YES;
}

/* env.share(text): the system share picker, anchored in the window. */
static BOOL share_text(NSString *text) {
    NSWindow *window = NSApp.keyWindow ?: NSApp.mainWindow ?: NSApp.windows.firstObject;
    NSView *view = window.contentView;
    if (!view || ![text isKindOfClass:NSString.class] || !text.length) return NO;
    NSSharingServicePicker *picker = [[NSSharingServicePicker alloc] initWithItems:@[text]];
    NSRect r = NSMakeRect(NSMidX(view.bounds), NSMidY(view.bounds), 1, 1);
    [picker showRelativeToRect:r ofView:view preferredEdge:NSRectEdgeMinY];
    return YES;
}
/* Strong definitions: they replace the weak "not here" stubs in
 * AppleHostStubs.m. */
NSString *BerrryUserHome(void) { return user_home ?: NSHomeDirectory(); }
/* A Mac always has a keyboard. */
int berrry_ios_hardware_keyboard(void) { return 1; }

/* service.jobs wants the process awake (env.keepalive): a Mac app keeps
 * running in the background anyway; an activity only keeps App Nap from
 * throttling its timers. */
static id<NSObject> keepalive_activity;
void berrry_keepalive_changed(int keep) {
    if (keep && !keepalive_activity) {
        keepalive_activity = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep
                                                                          reason:@"Berrry background job"];
    } else if (!keep && keepalive_activity) {
        [NSProcessInfo.processInfo endActivity:keepalive_activity];
        keepalive_activity = nil;
    }
}

/* The wine guest is running (BerrryHost.cpu_busy, on main). App Nap throttles
 * an app whose window is covered and that plays no audio (a muted game): it
 * took NFS II from 53 to 4 presents/s ~30 s after its window went behind
 * others, every guest thread and the GL executor slowed 6-10x. A
 * latency-critical, user-initiated activity keeps the app out of App Nap
 * while a guest runs; idle system sleep stays allowed. */
static id<NSObject> cpu_busy_activity;
void berrry_cpu_busy_changed(int on) {
    if (on && !cpu_busy_activity) {
        cpu_busy_activity = [NSProcessInfo.processInfo
            beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical
                              reason:@"Berrry: Windows program running"];
    } else if (!on && cpu_busy_activity) {
        [NSProcessInfo.processInfo endActivity:cpu_busy_activity];
        cpu_busy_activity = nil;
    }
}

/* Internal battery percent, or nil on a Mac without one (env.system.battery
 * is then null, never a guess). */
static NSNumber *battery_level(void) {
    CFTypeRef info = IOPSCopyPowerSourcesInfo();
    if (!info) return nil;
    CFArrayRef list = IOPSCopyPowerSourcesList(info);
    NSNumber *result = nil;
    for (CFIndex i = 0; list && i < CFArrayGetCount(list) && !result; i++) {
        NSDictionary *source = (__bridge NSDictionary *)IOPSGetPowerSourceDescription(info, CFArrayGetValueAtIndex(list, i));
        if (![source[@kIOPSTypeKey] isEqual:@kIOPSInternalBatteryType]) continue;
        int current = [source[@kIOPSCurrentCapacityKey] intValue], max = [source[@kIOPSMaxCapacityKey] intValue];
        if (max > 0) result = @(current * 100 / max);
    }
    if (list) CFRelease(list);
    CFRelease(info);
    return result;
}

id BerrryMacServicePerform(NSString *operation, NSArray *arguments) {
    id first = arguments.count ? arguments[0] : nil;
    if ([operation isEqual:@"battery.level"]) return battery_level();
    if ([operation isEqual:@"device.model"]) return @"Mac";
    if ([operation isEqual:@"keyboard.hardware"]) return @YES;
    if ([operation isEqual:@"clipboard.get"]) return [NSPasteboard.generalPasteboard stringForType:NSPasteboardTypeString];
    if ([operation isEqual:@"clipboard.set"]) {
        NSString *text = [first isKindOfClass:NSString.class] ? first : @"";
        [NSPasteboard.generalPasteboard clearContents];
        return @([NSPasteboard.generalPasteboard setString:text forType:NSPasteboardTypeString]);
    }
    if ([operation isEqual:@"terminal.directory"]) return terminal_directory();
    if ([operation hasPrefix:@"agents."] || [operation hasPrefix:@"projects."])
        return BerrryMacAgentsPerform(operation, arguments);
    if ([operation isEqual:@"apps.list"]) return apps_list();
    if ([operation isEqual:@"apps.open"]) return @(apps_open(first));
    if ([operation isEqual:@"share"]) return @(share_text(first));
    if ([operation isEqual:@"openUrl"]) {
        NSURL *url = [first isKindOfClass:NSString.class] ? [NSURL URLWithString:first] : nil;
        // Web and mail links only: a widget must not open file:// or app schemes.
        if (!url || ![@[@"http", @"https", @"mailto", @"tel", @"sms"] containsObject:url.scheme.lowercaseString]) return @NO;
        return @([NSWorkspace.sharedWorkspace openURL:url]);
    }
    return nil;
}
