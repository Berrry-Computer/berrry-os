#import <AppKit/AppKit.h>
#import <IOKit/ps/IOPowerSources.h>
#import <IOKit/ps/IOPSKeys.h>
#import "MacServices.h"
#import "../ios/Runtime.h"

static NSString *user_home;
void BerrryMacSetUserHome(NSString *path) { user_home = [path copy]; }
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
    if ([operation isEqual:@"openUrl"]) {
        NSURL *url = [first isKindOfClass:NSString.class] ? [NSURL URLWithString:first] : nil;
        // Web and mail links only: a widget must not open file:// or app schemes.
        if (!url || ![@[@"http", @"https", @"mailto", @"tel", @"sms"] containsObject:url.scheme.lowercaseString]) return @NO;
        return @([NSWorkspace.sharedWorkspace openURL:url]);
    }
    return nil;
}
