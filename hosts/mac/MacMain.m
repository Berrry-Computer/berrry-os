/* Berrry OS in a Mac window (docs/mac-berrry-os.md, M1): the AppKit shell
 * around the shared Apple runtime (hosts/ios/Runtime.m) and the engine.
 *
 * Paths come from Info.plist, which scripts/build-mac.sh writes:
 *   BerrryWidgetRoot  the widget tree (the repo's os),
 *                     run in place with hot reload
 *   BerrryDocuments   the data root: data/ (env.fs) and state/ (env.state)
 * BERRRY_WIDGET_ROOT / BERRRY_DOCUMENTS in the environment override both;
 * Develop > Choose Widget Root... stores a widget root in the user defaults,
 * which wins over Info.plist from the next launch. */
#import <AppKit/AppKit.h>
#import "BerrryMacView.h"
#import "MacDriver.h"
#import "MacAgents.h"
#import "../ios/Runtime.h"

@interface BerrryAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate>
@property(nonatomic, strong) NSWindow *window;
/* Resources/berrry-app.json of an exported single app
 * (scripts/export-mac-app.sh, docs/mac-berrry-os.md section 3); nil = the OS. */
@property(nonatomic, strong) NSDictionary *app;
@property(nonatomic, strong) BerrryMacView *canvas;
/* A folder handed over before launch finished (Dock drop, open -a). */
@property(nonatomic, copy) NSString *pendingProject;
@property(nonatomic) BOOL launched;
@end

/* --project PATH: the folder this window works in (Berrry Agent: one
 * process per project, docs/mac-berrry-os.md section 6). */
static NSString *project_argument(void) {
    NSArray *args = NSProcessInfo.processInfo.arguments;
    NSUInteger i = [args indexOfObject:@"--project"];
    return i != NSNotFound && i + 1 < args.count ? args[i + 1] : nil;
}

static NSString *setting(NSString *env, NSString *plistKey) {
    NSString *value = NSProcessInfo.processInfo.environment[env];
    if (value.length) return value;
    value = [NSUserDefaults.standardUserDefaults stringForKey:plistKey];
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
    NSString *name = self.app[@"name"] ?: @"Berrry";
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
    if ([self.app[@"projects"] boolValue]) {
        [file addItem:item(@"Open Folder…", @selector(openProject:), @"o", 0)];
        [file addItem:NSMenuItem.separatorItem];
    }
    [file addItem:item(@"Close Window", @selector(performClose:), @"w", 0)];
    NSMenu *view = submenu(bar, @"View");
    [view addItem:item(@"Enter Full Screen", @selector(toggleFullScreen:), @"f",
                       NSEventModifierFlagCommand | NSEventModifierFlagControl)];
    NSMenu *go = submenu(bar, @"Go");
    [go addItem:item(@"Back", @selector(goBack:), @"[", 0)];
    // Develop: the dev loop (docs/mac-berrry-os.md). The widget root is the
    // repo checkout's os/ for a build-mac.sh build; edits hot-reload on their
    // own, Reload JS forces it.
    NSMenu *develop = self.app ? nil : submenu(bar, @"Develop");
    [develop addItem:item(@"Reload JS", @selector(reloadJS:), @"r", 0)];
    [develop addItem:NSMenuItem.separatorItem];
    [develop addItem:item(@"Show Widget Root", @selector(showWidgetRoot:), nil, 0)];
    [develop addItem:item(@"Choose Widget Root…", @selector(chooseWidgetRoot:), nil, 0)];
    [develop addItem:item(@"Use Built-in Widget Root", @selector(resetWidgetRoot:), nil, 0)];
    [develop addItem:item(@"Show Data Folder", @selector(showDataFolder:), nil, 0)];
    NSMenu *window = submenu(bar, @"Window");
    [window addItem:item(@"Minimize", @selector(performMiniaturize:), @"m", 0)];
    [window addItem:item(@"Zoom", @selector(performZoom:), nil, 0)];
    NSApp.windowsMenu = window;
    NSApp.mainMenu = bar;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    NSString *resources = NSBundle.mainBundle.resourcePath;
    NSData *manifest = [NSData dataWithContentsOfFile:[resources stringByAppendingPathComponent:@"berrry-app.json"]];
    id app = manifest ? [NSJSONSerialization JSONObjectWithData:manifest options:0 error:nil] : nil;
    self.app = [app isKindOfClass:NSDictionary.class] && [app[@"entry"] isKindOfClass:NSString.class] ? app : nil;
    [self buildMenu];
    NSString *widgets = setting(@"BERRRY_WIDGET_ROOT", @"BerrryWidgetRoot");
    NSString *documents = setting(@"BERRRY_DOCUMENTS", @"BerrryDocuments");
    NSString *project = project_argument() ?: self.pendingProject;
    if (self.app) {
        // One app: its staged widgets (Resources/widgets, the runtime's
        // bundled root), its root screen, and data of its own under
        // ~/Library/Application Support/<bundle id>, shared with nothing.
        widgets = nil;
        berrry_set_root_widget([self.app[@"entry"] fileSystemRepresentation]);
        NSURL *support = [NSFileManager.defaultManager URLForDirectory:NSApplicationSupportDirectory inDomain:NSUserDomainMask
                                                     appropriateForURL:nil create:YES error:nil];
        NSString *base = [support.path stringByAppendingPathComponent:NSBundle.mainBundle.bundleIdentifier ?: @"com.berrry.app"];
        if ([self.app[@"projects"] boolValue]) {
            // One window = one project = one process, each with its own
            // data and state (two processes never write one env.state file).
            // Without --project: the last one, unless another window has it.
            BOOL explicit = project != nil;
            if (!project) project = [[NSUserDefaults.standardUserDefaults arrayForKey:@"BerrryAgentRecentProjects"] firstObject];
            NSString *locks = [base stringByAppendingPathComponent:@"projects"];
            if (project && !BerrryMacClaimProject(project, locks)) {
                if (explicit) { [NSApp terminate:nil]; return; }   // that window was activated instead
                project = nil;
            }
            project = BerrryMacProject();
            if (project && !documents)
                documents = [locks stringByAppendingPathComponent:BerrryMacProjectSlug(project)];
        }
        if (!documents) documents = base;
    } else if (project) {
        BerrryMacClaimProject(project, nil);   // the OS app: terminals start there, no lock
    }
    if (!documents) {
        // Not built by build-mac.sh: keep data next to the app, never in ~.
        documents = [[NSBundle.mainBundle.bundlePath stringByDeletingLastPathComponent]
                     stringByAppendingPathComponent:@"home"];
    }
    // A phone-shaped window by default; BERRRY_WINDOW=WxH (points) for tests.
    NSSize size = NSMakeSize(600, 800), minimum = NSMakeSize(360, 480);
    NSDictionary *win = [self.app[@"window"] isKindOfClass:NSDictionary.class] ? self.app[@"window"] : nil;
    if ([win[@"w"] doubleValue] >= 200 && [win[@"h"] doubleValue] >= 200) size = NSMakeSize([win[@"w"] doubleValue], [win[@"h"] doubleValue]);
    if ([win[@"minW"] doubleValue] >= 200 && [win[@"minH"] doubleValue] >= 200)
        minimum = NSMakeSize([win[@"minW"] doubleValue], [win[@"minH"] doubleValue]);
    NSString *requested = NSProcessInfo.processInfo.environment[@"BERRRY_WINDOW"];
    NSArray *parts = [requested componentsSeparatedByString:@"x"];
    if (parts.count == 2 && [parts[0] doubleValue] >= 320 && [parts[1] doubleValue] >= 320)
        size = NSMakeSize([parts[0] doubleValue], [parts[1] doubleValue]);
    self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, size.width, size.height)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable |
                  NSWindowStyleMaskResizable
          backing:NSBackingStoreBuffered defer:NO];
    self.window.title = self.app[@"name"] ?: @"Berrry";
    if (BerrryMacProject()) {
        self.window.title = [NSString stringWithFormat:@"%@ — %@", BerrryMacProject().lastPathComponent, self.window.title];
        self.window.representedURL = [NSURL fileURLWithPath:BerrryMacProject() isDirectory:YES];
    }
    self.window.contentMinSize = minimum;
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
    BerrryMacDriveStart(self.window, self.canvas);
    self.launched = YES;
}

/* A folder dropped on the Dock icon, `open -a "Berrry Agent" ~/code/x`, or
 * the Dock's recent items: that project's window (this one before launch). */
- (void)application:(NSApplication *)application openURLs:(NSArray<NSURL *> *)urls {
    for (NSURL *url in urls) {
        BOOL dir = NO;
        if (!url.isFileURL || ![NSFileManager.defaultManager fileExistsAtPath:url.path isDirectory:&dir] || !dir) continue;
        if (!self.launched) self.pendingProject = url.path;
        else BerrryMacOpenProject(url.path);
        return;
    }
}
- (void)openProject:(id)sender { BerrryMacAgentsPerform(@"projects.pick", @[]); }

- (void)goBack:(id)sender { [self.canvas goBack]; }

- (void)reloadJS:(id)sender { berrry_request_reload(); }
- (void)reveal:(NSString *)path {
    if (path.length) [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[[NSURL fileURLWithPath:path]]];
}
- (void)showWidgetRoot:(id)sender { [self reveal:self.canvas.widgetRoot]; }
- (void)showDataFolder:(id)sender { [self reveal:self.canvas.documents]; }
- (void)relaunchNotice:(NSString *)root {
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Widget root changed";
    alert.informativeText = [NSString stringWithFormat:@"%@\n\nQuit and reopen Berrry to run from it.", root];
    [alert beginSheetModalForWindow:self.window completionHandler:nil];
}
- (void)chooseWidgetRoot:(id)sender {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.message = @"Choose a Berrry widget tree (a checkout's os/ folder)";
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) {
        if (r != NSModalResponseOK) return;
        NSString *path = panel.URL.path;
        // A checkout root is fine too: use its os/.
        NSString *os = [path stringByAppendingPathComponent:@"os"];
        if ([NSFileManager.defaultManager fileExistsAtPath:[os stringByAppendingPathComponent:@"lib/_stdlib.js"]]) path = os;
        [NSUserDefaults.standardUserDefaults setObject:path forKey:@"BerrryWidgetRoot"];
        [self relaunchNotice:path];
    }];
}
- (void)resetWidgetRoot:(id)sender {
    [NSUserDefaults.standardUserDefaults removeObjectForKey:@"BerrryWidgetRoot"];
    NSString *root = NSBundle.mainBundle.infoDictionary[@"BerrryWidgetRoot"] ?: @"the app's own widgets";
    [self relaunchNotice:root];
}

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
