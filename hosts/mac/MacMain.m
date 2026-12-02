/* Berrry OS in a Mac window (docs/mac-berrry-os.md, M1): the AppKit shell
 * around the shared Apple runtime (hosts/ios/Runtime.m) and the engine.
 *
 * Paths come from Info.plist, which scripts/build-mac.sh writes:
 *   BerrryWidgetRoot  the widget tree (the repo's vibe/android/eink/minimal_phone),
 *                     run in place with hot reload
 *   BerrryDocuments   the data root: data/ (env.fs) and state/ (env.state)
 * BERRRY_WIDGET_ROOT / BERRRY_DOCUMENTS in the environment override both. */
#import <AppKit/AppKit.h>
#import "BerrryMacView.h"
#import "../ios/Runtime.h"

@interface BerrryAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) BerrryMacView *canvas;
@end

static NSString *setting(NSString *env, NSString *plistKey) {
    NSString *value = NSProcessInfo.processInfo.environment[env];
    if (value.length) return value;
    value = NSBundle.mainBundle.infoDictionary[plistKey];
    return [value isKindOfClass:NSString.class] && value.length ? value : nil;
}

static NSMenuItem *item(NSString *title, SEL action, NSString *key, NSEventModifierFlags mods) {
    NSMenuItem *menuItem = [[NSMenuItem alloc] initWithTitle:title action:action keyEquivalent:key ?: @""];
    if (mods) menuItem.keyEquivalentModifierMask = mods;
    return menuItem;
}
static NSMenu *submenu(NSMenu *bar, NSString *title) {
    NSMenuItem *top = [[NSMenuItem alloc] initWithTitle:title action:NULL keyEquivalent:@""];
    NSMenu *menu = [[NSMenu alloc] initWithTitle:title];
    top.submenu = menu;
    [bar addItem:top];
    return menu;
}

@implementation BerrryAppDelegate

- (void)buildMenu {
    NSMenu *bar = [NSMenu new];
    NSString *name = @"Berrry";
    NSMenu *app = submenu(bar, name);
    [app addItem:item([@"About " stringByAppendingString:name], @selector(orderFrontStandardAboutPanel:), nil, 0)];
    [app addItem:NSMenuItem.separatorItem];
    [app addItem:item([@"Hide " stringByAppendingString:name], @selector(hide:), @"h", 0)];
    [app addItem:item(@"Hide Others", @selector(hideOtherApplications:), @"h",
                      NSEventModifierFlagCommand | NSEventModifierFlagOption)];
    [app addItem:item(@"Show All", @selector(unhideAllApplications:), nil, 0)];
    [app addItem:NSMenuItem.separatorItem];
    [app addItem:item([@"Quit " stringByAppendingString:name], @selector(terminate:), @"q", 0)];
    NSMenu *file = submenu(bar, @"File");
    [file addItem:item(@"Close Window", @selector(performClose:), @"w", 0)];
    NSMenu *view = submenu(bar, @"View");
    [view addItem:item(@"Enter Full Screen", @selector(toggleFullScreen:), @"f",
                       NSEventModifierFlagCommand | NSEventModifierFlagControl)];
    NSMenu *go = submenu(bar, @"Go");
    [go addItem:item(@"Back", @selector(goBack:), @"[", 0)];
    NSMenu *window = submenu(bar, @"Window");
    [window addItem:item(@"Minimize", @selector(performMiniaturize:), @"m", 0)];
    [window addItem:item(@"Zoom", @selector(performZoom:), nil, 0)];
    NSApp.windowsMenu = window;
    NSApp.mainMenu = bar;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    [self buildMenu];
    NSString *resources = NSBundle.mainBundle.resourcePath;
    NSString *widgets = setting(@"BERRRY_WIDGET_ROOT", @"BerrryWidgetRoot");
    NSString *documents = setting(@"BERRRY_DOCUMENTS", @"BerrryDocuments");
    if (!documents) {
        // Not built by build-mac.sh: keep data next to the app, never in ~.
        documents = [[NSBundle.mainBundle.bundlePath stringByDeletingLastPathComponent]
                     stringByAppendingPathComponent:@"home"];
    }
    // A phone-shaped window by default; BERRRY_WINDOW=WxH (points) for tests.
    NSSize size = NSMakeSize(600, 800);
    NSString *requested = NSProcessInfo.processInfo.environment[@"BERRRY_WINDOW"];
    NSArray *parts = [requested componentsSeparatedByString:@"x"];
    if (parts.count == 2 && [parts[0] doubleValue] >= 320 && [parts[1] doubleValue] >= 320)
        size = NSMakeSize([parts[0] doubleValue], [parts[1] doubleValue]);
    self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, size.width, size.height)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable |
                  NSWindowStyleMaskResizable
          backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"Berrry";
    self.window.contentMinSize = NSMakeSize(360, 480);
    self.window.delegate = self;
    // No saved-state files: M1 keeps everything it writes under build/mac/.
    self.window.restorable = NO;
    self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    self.window.releasedWhenClosed = NO;
    self.canvas = [[BerrryMacView alloc] initWithFrame:NSMakeRect(0, 0, size.width, size.height)
                                             resources:resources widgetRoot:widgets documents:documents];
    self.canvas.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.window.contentView = self.canvas;
    [self.window center];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)goBack:(id)sender { [self.canvas goBack]; }

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)app { return YES; }
- (BOOL)applicationSupportsSecureRestorableState:(NSApplication *)app { return YES; }

/* Quit saves env.state and the route on the JS thread, then terminates;
 * main never waits for JS (docs/threading.md). */
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)app {
    if (!self.canvas.ready) return NSTerminateNow;
    berrry_save(^{ [NSApp replyToApplicationShouldTerminate:YES]; });
    return NSTerminateLater;
}
@end

int main(int argc, const char **argv) {
    (void)argc; (void)argv;
    // The engine logs on stdout (route=, navigate=, frame_timing): line by
    // line, so a run from the shell or a log file shows it as it happens.
    setvbuf(stdout, NULL, _IOLBF, 0);
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        app.activationPolicy = NSApplicationActivationPolicyRegular;
        BerrryAppDelegate *delegate = [BerrryAppDelegate new];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
