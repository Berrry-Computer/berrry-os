#import <Contacts/Contacts.h>
#import "AgentSettings.h"
#import "NativeServices.h"
#import "Runtime.h"
#if BERRRY_TERMINAL
#import "TerminalSession.h"
#endif
#import "AudioPlayer.h"
#import "AudioCapture.h"
#import "PCMPlayer.h"
#import "AlarmProvider.h"
#import "HapticController.h"
#import "LocationProvider.h"
#import "LightController.h"
#import "ContactsProvider.h"
#import "CalendarProvider.h"
#import "CameraController.h"
#import "NetworkStatus.h"
#import "PhotosProvider.h"
#import "OpenIn.h"
#import <MessageUI/MessageUI.h>
#import <GameController/GameController.h>
#import <AVFoundation/AVFoundation.h>
#import <WebKit/WebKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#include <stdatomic.h>

/* Is an iPad keyboard attached: -1 not known yet, else 0/1. Read by the JS
 * thread without a hop to main: the first GCKeyboard access starts the
 * GameController framework, which held main 1.4-1.6s at launch (an IPC to the
 * HID server), so that access happens once on a background queue and the
 * connect/disconnect notifications keep the flag current. */
static atomic_int hardware_keyboard = -1;
int berrry_ios_hardware_keyboard(void) { return atomic_load(&hardware_keyboard); }

@interface BerrryNativeServices () <WKNavigationDelegate, WKUIDelegate, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate, MFMessageComposeViewControllerDelegate>
@property(nonatomic,weak) UIView *canvas;
@property(nonatomic) BOOL configuringAgent;
@property(nonatomic,strong) NSMutableDictionary<NSNumber *, WKWebView *> *tabs;
#if BERRRY_TERMINAL
@property(nonatomic,strong) NSMutableDictionary<NSNumber *, BerrryTerminalSession *> *terminals;
#endif
@property(nonatomic) NSInteger nextTab;
@property(nonatomic) NSInteger activeTab;
@property(nonatomic) CGRect webRect;
@property(nonatomic) BOOL webVisible;
@property(nonatomic,copy) NSString *importDirectory;
@property(nonatomic,strong) NSDictionary *documentStatus;
@property(nonatomic,strong) BerrryAudioPlayer *audio;
@property(nonatomic,strong) BerrryPhotosProvider *photos;
@property(nonatomic,strong) BerrryAudioCapture *microphone;
@property(atomic,strong) BerrryPCMPlayer *pcm;   // pcm.* run on the JS thread
@property(nonatomic,strong) BerrryAlarmProvider *alarms;
@property(nonatomic,strong) BerrryHapticController *haptics;
@property(nonatomic,copy) NSDictionary *pendingAlarmNotification;
@property(nonatomic,strong) BerrryLocationProvider *location;
@property(nonatomic,strong) BerrryLightController *light;
@property(nonatomic,strong) BerrryNetworkStatus *network;
@property(nonatomic,copy) NSString *messageResult;
@property(nonatomic) BOOL observingVolume;
@property(nonatomic,strong) BerrryContactsProvider *contacts;
@property(nonatomic,strong) BerrryCalendarProvider *calendar;
@property(nonatomic,strong) BerrryCameraController *camera;
@property(nonatomic) BOOL cameraVisible;
#if DEBUG
@property(nonatomic,strong) NSMutableArray *contactFixture;
@property(nonatomic,strong) NSMutableArray *calendarFixture;
@property(nonatomic) NSUInteger calendarFixtureRevision;
@property(nonatomic) BOOL cameraFixtureWritten;
#endif
@end

// {label, launch URL}. Order is the drawer order. Max 50 schemes (iOS limit
// on LSApplicationQueriesSchemes); keep project.yml in sync.
static NSArray<NSArray<NSString *> *> *BerrryAppCatalog(void) {
    return @[
        @[@"App Store", @"itms-apps://"], @[@"Books", @"ibooks://"], @[@"Calendar", @"calshow://"],
        @[@"FaceTime", @"facetime://"], @[@"Files", @"shareddocuments://"], @[@"Mail", @"message://"],
        @[@"Maps", @"maps://"], @[@"Music", @"music://"], @[@"Notes", @"mobilenotes://"],
        @[@"Photos", @"photos-redirect://"], @[@"Podcasts", @"podcasts://"], @[@"Reminders", @"x-apple-reminderkit://"],
        @[@"Shortcuts", @"shortcuts://"], @[@"Wallet", @"shoebox://"],
        @[@"Chrome", @"googlechrome://"], @[@"Discord", @"discord://"], @[@"Firefox", @"firefox://"],
        @[@"Gmail", @"googlegmail://"], @[@"Google Maps", @"comgooglemaps://"], @[@"Instagram", @"instagram://"],
        @[@"Kindle", @"kindle://"], @[@"Messenger", @"fb-messenger://"], @[@"Netflix", @"nflx://"],
        @[@"Notion", @"notion://"], @[@"Obsidian", @"obsidian://"], @[@"Signal", @"sgnl://"],
        @[@"Slack", @"slack://"], @[@"Spotify", @"spotify://"], @[@"Telegram", @"tg://"],
        @[@"Uber", @"uber://"], @[@"Waze", @"waze://"], @[@"WhatsApp", @"whatsapp://"],
        @[@"X", @"twitter://"], @[@"YouTube", @"youtube://"], @[@"Zoom", @"zoomus://"],
    ];
}

@implementation BerrryNativeServices
- (instancetype)initWithCanvas:(UIView *)canvas {
    if ((self = [super init])) {
        _canvas = canvas;
        _tabs = [NSMutableDictionary dictionary];
#if BERRRY_TERMINAL
        _terminals = [NSMutableDictionary dictionary];
#endif
        _nextTab = 1;
        // Attaching or detaching an iPad keyboard changes env.system.hardwareKeyboard.
        for (NSNotificationName name in @[GCKeyboardDidConnectNotification, GCKeyboardDidDisconnectNotification])
            [NSNotificationCenter.defaultCenter addObserverForName:name object:nil queue:nil
                usingBlock:^(NSNotification *note) {
                    atomic_store(&hardware_keyboard, [note.name isEqualToString:GCKeyboardDidConnectNotification]);
                    berrry_native_changed();
                }];
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
            int expected = -1;   // a notification that already landed wins
            atomic_compare_exchange_strong(&hardware_keyboard, &expected, GCKeyboard.coalescedKeyboard != nil);
            berrry_native_changed();
        });
        NSString *alarmNamespace = @"com.berrry.alarms";
#if DEBUG
        NSString *testRun = NSProcessInfo.processInfo.environment[@"BERRRY_TEST_RUN"];
        if ([[NSUUID alloc] initWithUUIDString:testRun ?: @""]) alarmNamespace = [alarmNamespace stringByAppendingFormat:@".test.%@", testRun];
#endif
        _alarms = [[BerrryAlarmProvider alloc] initWithCenter:UNUserNotificationCenter.currentNotificationCenter defaults:NSUserDefaults.standardUserDefaults namespace:alarmNamespace];
        __weak typeof(self) weak = self;
        _alarms.notificationOpened = ^(NSDictionary *payload) {
            weak.pendingAlarmNotification = payload;
            berrry_open_clock();
        };
    }
    return self;
}
- (void)showAgentSettingsError:(NSError *)error {
    UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"Fx settings" message:error.localizedDescription preferredStyle:UIAlertControllerStyleAlert];
    [alert addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:nil]];
    [[self presenter] presentViewController:alert animated:YES completion:nil];
}
// UIAlertAction handlers run before automatic dismissal has completed. Finish
// dismissal before reporting a Keychain/validation error, otherwise presenter
// is still occupied and the error disappears. Keep setup gated through the write.
- (void)changeAgentSettingsFrom:(UIAlertController *)alert operation:(NSError *(^)(void))operation {
    self.configuringAgent = YES;
    [alert dismissViewControllerAnimated:YES completion:^{
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{
            NSError *error = operation();
            dispatch_async(dispatch_get_main_queue(), ^{
                self.configuringAgent = NO;
                if (error) [self showAgentSettingsError:error];
            });
        });
    }];
}
- (BOOL)configureAgent {
    if (self.configuringAgent || ![self presenter]) return NO;
    self.configuringAgent = YES;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{
        NSError *error;
        NSDictionary *config = [BerrryAgentSettings.shared configuration:&error];
        NSString *model = config[@"model"];
        BOOL hasKey = [config[@"key"] length] > 0;
        dispatch_async(dispatch_get_main_queue(), ^{
            self.configuringAgent = NO;
            if (error) { [self showAgentSettingsError:error]; return; }
            UIViewController *presenter = [self presenter];
            if (!presenter) return;
            UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"Fx setup" message:hasKey ? @"Gateway key saved. Leave the key blank to keep it. Leave model blank for Fx's default." : @"Enter a Vercel AI Gateway API key. Leave model blank for Fx's default." preferredStyle:UIAlertControllerStyleAlert];
            [alert addTextFieldWithConfigurationHandler:^(UITextField *field) {
                field.placeholder = @"API key"; field.secureTextEntry = YES;
                field.autocorrectionType = UITextAutocorrectionTypeNo; field.autocapitalizationType = UITextAutocapitalizationTypeNone;
                field.accessibilityIdentifier = @"fx_api_key";
            }];
            [alert addTextFieldWithConfigurationHandler:^(UITextField *field) {
                field.placeholder = @"Model ID (optional)"; field.text = model;
                field.autocorrectionType = UITextAutocorrectionTypeNo; field.autocapitalizationType = UITextAutocapitalizationTypeNone;
                field.accessibilityIdentifier = @"fx_model";
            }];
            [alert addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:nil]];
            [alert addAction:[UIAlertAction actionWithTitle:@"Save" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
                NSString *key = alert.textFields[0].text.length ? [alert.textFields[0].text copy] : nil;
                NSString *selected = [alert.textFields[1].text copy];
                alert.textFields[0].text = @"";
                [self changeAgentSettingsFrom:alert operation:^NSError *{
                    NSError *saveError = nil;
                    [BerrryAgentSettings.shared saveKey:key model:selected error:&saveError];
                    return saveError;
                }];
            }]];
            if (hasKey || model.length) [alert addAction:[UIAlertAction actionWithTitle:@"Remove settings" style:UIAlertActionStyleDestructive handler:^(UIAlertAction *action) {
                [self changeAgentSettingsFrom:alert operation:^NSError *{
                    NSError *removeError = nil;
                    [BerrryAgentSettings.shared remove:&removeError];
                    return removeError;
                }];
            }]];
            [presenter presentViewController:alert animated:YES completion:nil];
        });
    });
    return YES;
}
- (void)messageComposeViewController:(MFMessageComposeViewController *)controller
                 didFinishWithResult:(MessageComposeResult)result {
    self.messageResult = result == MessageComposeResultSent ? @"sent" :
        result == MessageComposeResultFailed ? @"failed" : @"cancelled";
    [controller dismissViewControllerAnimated:YES completion:nil];
    berrry_native_changed();
}
- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    if ([keyPath isEqualToString:@"outputVolume"])
        dispatch_async(dispatch_get_main_queue(), ^{ berrry_native_changed(); });
}
- (WKWebView *)web { return self.tabs[@(self.activeTab)]; }
- (NSString *)documentsDirectory {
    return [NSFileManager.defaultManager URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject.path;
}
- (UIViewController *)presenter {
    UIViewController *controller = self.canvas.window.rootViewController;
    return controller.presentedViewController ? nil : controller;
}
- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller {
    self.importDirectory = nil;
    self.documentStatus = @{@"state":@"cancelled"};
    berrry_native_changed();
}
- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
    // A sheet swipe does not necessarily invoke the picker's Cancel callback.
    // Selection clears importDirectory before copying, so dismissal must not
    // replace an in-flight copy or its completed result with cancellation.
    if (self.importDirectory && [self.documentStatus[@"state"] isEqual:@"picking"])
        [self documentPickerWasCancelled:nil];
}
- (void)documentPicker:(UIDocumentPickerViewController *)controller didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
    NSString *directory = self.importDirectory;
    self.importDirectory = nil;
    NSURL *source = urls.firstObject;
    if (!directory || !source) return;
    self.documentStatus = @{@"state":@"copying"};
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        BOOL scoped = [source startAccessingSecurityScopedResource];
        __block NSError *copyError = nil;
        NSError *coordinationError = nil;
        __block NSString *path = nil;
        NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
        [coordinator coordinateReadingItemAtURL:source options:0 error:&coordinationError byAccessor:^(NSURL *url) {
            // Each import owns a new directory; repeated filenames never replace files.
            NSString *folder = [directory stringByAppendingPathComponent:[@"Import-" stringByAppendingString:NSUUID.UUID.UUIDString]];
            if (![NSFileManager.defaultManager createDirectoryAtPath:folder withIntermediateDirectories:NO attributes:nil error:&copyError]) return;
            path = [folder stringByAppendingPathComponent:url.lastPathComponent];
            if (![NSFileManager.defaultManager copyItemAtURL:url toURL:[NSURL fileURLWithPath:path] error:&copyError])
                [NSFileManager.defaultManager removeItemAtPath:folder error:nil];
        }];
        if (scoped) [source stopAccessingSecurityScopedResource];
        NSError *error = coordinationError ?: copyError;
        dispatch_async(dispatch_get_main_queue(), ^{
            self.documentStatus = error ? @{@"state":@"error", @"error":error.localizedDescription} : @{@"state":@"imported", @"path":path ?: @""};
            berrry_native_changed();
        });
    });
}
- (NSInteger)createTab:(NSString *)url {
    WKWebViewConfiguration *configuration = [WKWebViewConfiguration new];
    WKWebView *web = [[WKWebView alloc] initWithFrame:CGRectZero configuration:configuration];
    web.navigationDelegate = self;
    web.UIDelegate = self;
    web.accessibilityIdentifier = @"berrry_browser";
    web.hidden = YES;
    NSInteger identifier = self.nextTab++;
    self.tabs[@(identifier)] = web;
    [self.canvas addSubview:web];
    if (url.length) [self load:url in:web];
    return identifier;
}
- (void)layoutWeb {
    for (NSNumber *identifier in self.tabs) {
        WKWebView *web = self.tabs[identifier];
        web.frame = self.webRect;
        web.hidden = !self.webVisible || identifier.integerValue != self.activeTab;
    }
}
- (void)load:(NSString *)value in:(WKWebView *)web {
    NSURL *url = [NSURL URLWithString:value];
    // Web pages cannot navigate into the app's private files or invoke schemes.
    if (![@[@"http", @"https", @"about"] containsObject:url.scheme.lowercaseString]) return;
    [web loadRequest:[NSURLRequest requestWithURL:url]];
}
- (void)request:(NSString *)operation arguments:(NSArray *)arguments completion:(void (^)(NSDictionary *))completion {
    if ([operation hasPrefix:@"alarms."]) {
        [self.alarms request:[operation substringFromIndex:7] arguments:arguments completion:completion]; return;
    }
    if ([operation isEqual:@"pcm.write"]) {
        if (!self.pcm) { completion(@{@"error":@"PCM playback is not running"}); return; }
        [self.pcm write:arguments.firstObject completion:completion]; return;
    }
    if ([operation hasPrefix:@"calendar."]) {
#if DEBUG
        NSDictionary *env = NSProcessInfo.processInfo.environment;
        if ([env[@"BERRRY_CALENDAR_FIXTURE"] isEqual:@"1"] && [[NSUUID alloc] initWithUUIDString:env[@"BERRRY_TEST_RUN"] ?: @""]) {
            if (!self.calendarFixture) self.calendarFixture = [NSMutableArray array];
            if ([operation isEqual:@"calendar.listCalendars"]) {
                completion(@{@"data":@[@{@"id":@"fixture-calendar", @"name":@"Test calendar", @"tz":NSTimeZone.localTimeZone.name, @"writable":@YES, @"visible":@YES}]}); return;
            }
            if ([operation isEqual:@"calendar.listEvents"]) { completion(@{@"data":self.calendarFixture.copy}); return; }
            if ([operation isEqual:@"calendar.addEvent"]) {
                NSMutableDictionary *row = [arguments.firstObject mutableCopy];
                row[@"id"] = @"fixture-event"; row[@"eventId"] = row[@"id"];
                [self.calendarFixture addObject:row]; self.calendarFixtureRevision++;
                completion(@{@"data":row[@"id"]}); return;
            }
            if ([operation isEqual:@"calendar.updateEvent"]) {
                [self.calendarFixture.firstObject addEntriesFromDictionary:arguments.firstObject]; self.calendarFixtureRevision++;
                completion(@{@"data":@1}); return;
            }
            if ([operation isEqual:@"calendar.removeEvent"]) {
                [self.calendarFixture removeAllObjects]; self.calendarFixtureRevision++;
                completion(@{@"data":@1}); return;
            }
        }
#endif
        if (!self.calendar) self.calendar = [BerrryCalendarProvider new];
        [self.calendar request:[operation substringFromIndex:9] arguments:arguments completion:completion];
        return;
    }
    if ([operation hasPrefix:@"contacts."]) {
#if DEBUG
        NSDictionary *testEnv = NSProcessInfo.processInfo.environment;
        if ([testEnv[@"BERRRY_CONTACTS_FIXTURE"] isEqual:@"1"] && [[NSUUID alloc] initWithUUIDString:testEnv[@"BERRRY_TEST_RUN"] ?: @""]) {
            if (!self.contactFixture) self.contactFixture = [NSMutableArray arrayWithObject:@{@"rawId":@"fixture-alice", @"name":@"Alice Fixture", @"phone":@"5550100", @"email":@"alice@example.invalid"}];
            if ([operation isEqual:@"contacts.list"]) { completion(@{@"data":self.contactFixture.copy}); return; }
            if ([operation isEqual:@"contacts.add"]) {
                NSMutableDictionary *row = [arguments.firstObject mutableCopy];
                row[@"rawId"] = NSUUID.UUID.UUIDString;
                [self.contactFixture addObject:row];
                completion(@{@"data":row[@"rawId"]}); return;
            }
            completion(@{@"error":@"Unsupported fixture operation"}); return;
        }
#endif
        if (!self.contacts) self.contacts = [BerrryContactsProvider new];
        [self.contacts request:[operation substringFromIndex:9] arguments:arguments completion:completion];
        return;
    }
    if ([operation hasPrefix:@"photos."]) {
        if (!self.photos) self.photos = [BerrryPhotosProvider new];
        [self.photos request:[operation substringFromIndex:7] arguments:arguments completion:completion];
        return;
    }
    if ([operation isEqual:@"location.request"]) {
        if (!self.location) self.location = [BerrryLocationProvider new];
        [self.location request:completion];
    } else completion(@{@"error":@"Unsupported native request"});
}
- (id)perform:(NSString *)operation arguments:(NSArray *)args {
    if ([operation hasPrefix:@"haptics."]) {
        if ([operation isEqual:@"haptics.supported"]) return @(BerrryHapticController.supported);
        if (!self.haptics) self.haptics = [BerrryHapticController new];
        if ([operation isEqual:@"haptics.play"]) return @([self.haptics play:args.firstObject]);
        if ([operation isEqual:@"haptics.stop"]) [self.haptics stop];
        return nil;
    }
    if ([operation isEqual:@"alarms.consumeNotification"]) {
        NSDictionary *payload = self.pendingAlarmNotification; self.pendingAlarmNotification = nil; return payload;
    }
    if ([operation hasPrefix:@"camera."]) {
        NSString *root = self.documentsDirectory;
#if DEBUG
        NSString *testRun = NSProcessInfo.processInfo.environment[@"BERRRY_TEST_RUN"];
        if ([[NSUUID alloc] initWithUUIDString:testRun ?: @""])
            root = [root stringByAppendingPathComponent:[@"TestRuns" stringByAppendingPathComponent:testRun]];
#endif
        NSString *directory = [root stringByAppendingPathComponent:@"data/photos"];
#if DEBUG
        if (!self.cameraFixtureWritten && [[NSUUID alloc] initWithUUIDString:testRun ?: @""] &&
            [NSProcessInfo.processInfo.environment[@"BERRRY_CAMERA_FIXTURE"] isEqual:@"1"]) {
            self.cameraFixtureWritten = YES;
            UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:CGSizeMake(240,160)];
            NSData *data = [renderer JPEGDataWithCompressionQuality:0.9 actions:^(UIGraphicsImageRendererContext *context) {
                [UIColor.whiteColor setFill]; UIRectFill(CGRectMake(0,0,240,160));
                [UIColor.blackColor setFill]; UIRectFill(CGRectMake(20,20,80,120));
                UIRectFill(CGRectMake(140,50,80,60));
            }];
            [BerrryCameraController savePhotoData:data directory:directory error:nil];
        }
#endif
        if ([operation isEqual:@"camera.directory"]) return directory;
        if (!self.camera) {
            self.camera = [[BerrryCameraController alloc] initWithDirectory:directory];
            self.camera.preview.userInteractionEnabled = NO;
            self.camera.preview.hidden = YES;
            [self.canvas addSubview:self.camera.preview];
        }
        if ([operation isEqual:@"camera.stop"]) {
            [self.camera stop]; self.camera.preview.hidden = YES; self.cameraVisible = NO; return nil;
        }
        if ([operation isEqual:@"camera.status"]) {
#if DEBUG
            if ([[NSUUID alloc] initWithUUIDString:testRun ?: @""] &&
                [NSProcessInfo.processInfo.environment[@"BERRRY_CAMERA_QR_FIXTURE"] isEqual:@"1"]) {
                NSMutableDictionary *status = [self.camera.status mutableCopy];
                status[@"qr"] = @"https://example.com/qr-layout-fixture";
                return status;
            }
#endif
            return self.camera.status;
        }
        if ([operation isEqual:@"camera.start"]) [self.camera start];
        if ([operation isEqual:@"camera.flip"]) [self.camera flip];
        if ([operation isEqual:@"camera.capture"]) [self.camera captureMonochrome:[args.firstObject boolValue]];
        if ([operation isEqual:@"camera.flash"]) [self.camera setFlash:[args.firstObject boolValue]];
        if ([operation isEqual:@"camera.exposure"]) [self.camera setExposure:[args.firstObject floatValue]];
        if ([operation isEqual:@"camera.focus"] && args.count == 2) {
            CGFloat scale = self.canvas.contentScaleFactor;
            CGPoint point = CGPointMake([args[0] doubleValue]/scale - self.camera.preview.frame.origin.x,
                                        [args[1] doubleValue]/scale - self.camera.preview.frame.origin.y);
            [self.camera focusAtPoint:point];
        }
        if ([operation isEqual:@"camera.setRect"] && args.count == 4) {
            CGFloat scale = self.canvas.contentScaleFactor;
            self.camera.preview.frame = CGRectMake([args[0] doubleValue]/scale, [args[1] doubleValue]/scale,
                                                   MAX(0,[args[2] doubleValue]/scale), MAX(0,[args[3] doubleValue]/scale));
            self.camera.preview.hidden = ![self.camera.status[@"state"] isEqual:@"ready"]; self.cameraVisible = YES;
        }
        return nil;
    }
    if ([operation isEqual:@"calendar.timezone"]) return NSTimeZone.localTimeZone.name;
    if ([operation isEqual:@"calendar.revision"]) {
#if DEBUG
        if (self.calendarFixture) return @(self.calendarFixtureRevision);
#endif
        if (!self.calendar) self.calendar = [BerrryCalendarProvider new];
        return @(self.calendar.revision);
    }
    if ([operation isEqual:@"location.get"]) {
        if (!self.location) self.location = [BerrryLocationProvider new];
        return self.location.lastKnown;
    }
    if ([operation isEqual:@"location.providers"]) return @[@"corelocation"];
    // Reads the grant without asking: only list/add/remove raise the dialog.
    if ([operation isEqual:@"contacts.status"]) {
#if DEBUG
        NSDictionary *testEnv = NSProcessInfo.processInfo.environment;
        if ([testEnv[@"BERRRY_CONTACTS_FIXTURE"] isEqual:@"1"]) return @"granted";
#endif
        switch ([CNContactStore authorizationStatusForEntityType:CNEntityTypeContacts]) {
            case CNAuthorizationStatusNotDetermined: return @"unknown";
            case CNAuthorizationStatusDenied:
            case CNAuthorizationStatusRestricted: return @"denied";
            default: return @"granted";
        }
    }
    if ([operation hasPrefix:@"pcm."]) {
        // Called on the JS thread (call_native), never main: see PCMPlayer.h.
        @synchronized (self) { if (!self.pcm) self.pcm = [BerrryPCMPlayer new]; }
        if ([operation isEqual:@"pcm.start"]) {
            dispatch_async(dispatch_get_main_queue(), ^{ [self.audio perform:@"pause" arguments:@[]]; [self.microphone stop]; });
            return [self.pcm start];
        }
        if ([operation isEqual:@"pcm.stop"]) [self.pcm stop];
        return self.pcm.status;
    }
    if ([operation hasPrefix:@"microphone."]) {
        if (!self.microphone) {
            NSString *root = self.documentsDirectory;
#if DEBUG
            NSString *testRun = NSProcessInfo.processInfo.environment[@"BERRRY_TEST_RUN"];
            if ([[NSUUID alloc] initWithUUIDString:testRun ?: @""]) root = [root stringByAppendingPathComponent:[@"TestRuns" stringByAppendingPathComponent:testRun]];
#endif
            self.microphone = [[BerrryAudioCapture alloc] initWithDirectory:[root stringByAppendingPathComponent:@"data/recordings"]];
        }
        if ([operation isEqual:@"microphone.start"]) { [self.pcm stop]; [self.audio perform:@"pause" arguments:@[]]; }
        return [self.microphone perform:[operation substringFromIndex:11] arguments:args];
    }
    if ([operation hasPrefix:@"audio."]) {
        if ([@[@"audio.play", @"audio.queue", @"audio.resume"] containsObject:operation]) [self.microphone stop];
        if (!self.audio) self.audio = [BerrryAudioPlayer new];
        return [self.audio perform:[operation substringFromIndex:6] arguments:args];
    }
    if ([operation isEqualToString:@"agents.configure"]) return @([self configureAgent]);
#if BERRRY_TERMINAL
    if ([operation isEqualToString:@"terminal.start"]) {
        BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:args[0]];
        if (!terminal) return @(-1);
        self.terminals[@(terminal.clientFD)] = terminal;
        return @(terminal.clientFD);
    }
    if ([operation isEqualToString:@"terminal.alive"]) return @(!self.terminals[args[0]].closed && self.terminals[args[0]] != nil);
    if ([operation isEqualToString:@"terminal.stop"]) {
        [self.terminals[args[0]] stop]; [self.terminals removeObjectForKey:args[0]]; return @YES;
    }
    if ([operation isEqualToString:@"terminal.reply"]) return @([self.terminals[args[0]] enqueueReply:args[1]]);
    if ([operation isEqualToString:@"terminal.paste"]) return @([self.terminals[args[0]] enqueuePaste:args[1]]);
    if ([operation isEqualToString:@"terminal.execute"]) return @([self.terminals[args[0]] executeArguments:args[1]]);
    if ([operation isEqualToString:@"terminal.write"]) return @([self.terminals[args[0]] enqueueInput:args[1]]);
    if ([operation isEqualToString:@"terminal.control"]) {
        [self.terminals[args[0]] control:[args[1] unsignedCharValue]]; return @YES;
    }
    if ([operation isEqualToString:@"terminal.resize"]) {
        [self.terminals[args[0]] resizeColumns:[args[1] intValue] rows:[args[2] intValue]]; return @YES;
    }
    if ([operation isEqualToString:@"terminal.poll"]) {
        for (BerrryTerminalSession *terminal in self.terminals.allValues) [terminal pump];
        return @YES;
    }
#endif
    id first = args.count ? args[0] : nil;
    NSString *text = [first isKindOfClass:NSString.class] ? first : @"";
    // Photos library, picked folders, the Open in Berrry inbox (OpenIn.h).
    if ([operation isEqualToString:@"photos.status"]) {
        if (!self.photos) self.photos = [BerrryPhotosProvider new];
        return self.photos.status;
    }
    if ([operation isEqualToString:@"folders.list"]) return [BerrryFolders.shared list];
    if ([operation isEqualToString:@"folders.status"]) return [BerrryFolders.shared status];
    if ([operation isEqualToString:@"folders.pick"]) return @([BerrryFolders.shared pickFrom:self.presenter]);
    if ([operation isEqualToString:@"folders.remove"]) return @([BerrryFolders.shared remove:text]);
    if ([operation isEqualToString:@"inbox.directory"]) return [BerrryInbox directory];
    if ([operation isEqualToString:@"inbox.collect"]) return @([BerrryInbox collect]);
    if ([operation isEqualToString:@"documents.directory"]) return self.documentsDirectory;
    if ([operation isEqualToString:@"documents.status"]) return self.documentStatus ?: @{@"state":@"idle"};
    if ([operation isEqualToString:@"documents.import"]) {
        if ([@[@"picking", @"copying"] containsObject:self.documentStatus[@"state"]]) return @NO;
        NSString *directory = text.stringByResolvingSymlinksInPath;
        NSString *root = self.documentsDirectory.stringByResolvingSymlinksInPath;
        BOOL isDirectory = NO;
        if ((! [directory isEqual:root] && ![directory hasPrefix:[root stringByAppendingString:@"/"]]) ||
            ![NSFileManager.defaultManager fileExistsAtPath:directory isDirectory:&isDirectory] || !isDirectory) return @NO;
        UIViewController *presenter = self.presenter;
        if (!presenter || presenter.isBeingDismissed || presenter.presentedViewController) return @NO;
        UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:@[UTTypeItem] asCopy:YES];
        picker.delegate = self;
        self.importDirectory = directory;
        self.documentStatus = @{@"state":@"picking"};
        [presenter presentViewController:picker animated:YES completion:nil];
        picker.presentationController.delegate = self;
        return @YES;
    }
    if ([operation isEqualToString:@"documents.export"]) {
        BOOL isDirectory = NO;
        if (!text.isAbsolutePath || ![NSFileManager.defaultManager fileExistsAtPath:text isDirectory:&isDirectory] || isDirectory) return @NO;
        UIViewController *presenter = self.presenter;
        if (!presenter || presenter.isBeingDismissed || presenter.presentedViewController) return @NO;
        UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc] initForExportingURLs:@[[NSURL fileURLWithPath:text]] asCopy:YES];
        [presenter presentViewController:picker animated:YES completion:nil];
        return @YES;
    }
    if ([operation hasPrefix:@"light."]) {
        if (!self.light) self.light = [[BerrryLightController alloc] initWithScreen:self.canvas.window.screen ?: UIScreen.mainScreen];
        if ([operation isEqual:@"light.status"]) return self.light.status;
        if ([operation isEqual:@"light.torch"]) return [self.light setTorch:[first boolValue]];
        if ([operation isEqual:@"light.brightness"] && [first isKindOfClass:NSNumber.class]) return @([self.light setBrightness:[first doubleValue]]);
    }
    // From the JS thread at the end of a frame (Runtime.m, note_service):
    // the services no widget touched this frame. PCM stops right here, like
    // every pcm.* call; the rest touch UIKit, so main does them, queued
    // ahead of any later call that would restart them.
    if ([operation isEqualToString:@"frame.stop"]) {
        int stop = [first intValue];
        if (stop & 1) [self.pcm stop];
        dispatch_block_t ui = ^{
            if (stop & 2) [self.microphone stop];
            if ((stop & 4) && self.cameraVisible) {
                [self.camera stop]; self.camera.preview.hidden = YES; self.cameraVisible = NO;
            }
            if (stop & 8) [self.light reset];
            if (stop & 16) { self.webVisible = NO; [self layoutWeb]; }
        };
        if (NSThread.isMainThread) ui(); else dispatch_async(dispatch_get_main_queue(), ui);
        return nil;
    }
    if ([operation isEqualToString:@"network.status"]) {
        if (!self.network) self.network = [BerrryNetworkStatus new];
        return self.network.status;
    }
    // System handoff: the app composes, the user sends from the system sheet.
    if ([operation isEqualToString:@"handoff.canCall"])
        return @([UIApplication.sharedApplication canOpenURL:[NSURL URLWithString:@"tel:1"]]);
    if ([operation isEqualToString:@"messages.canCompose"]) return @(MFMessageComposeViewController.canSendText);
    if ([operation isEqualToString:@"messages.result"]) return self.messageResult ?: @"";
    if ([operation isEqualToString:@"messages.compose"]) {
        UIViewController *presenter = [self presenter];
        if (!presenter || !MFMessageComposeViewController.canSendText) return @NO;
        MFMessageComposeViewController *compose = [MFMessageComposeViewController new];
        compose.messageComposeDelegate = self;
        NSString *recipient = args.count > 0 && [args[0] isKindOfClass:NSString.class] ? args[0] : @"";
        NSString *body = args.count > 1 && [args[1] isKindOfClass:NSString.class] ? args[1] : @"";
        if (recipient.length) compose.recipients = @[recipient];
        compose.body = body;
        self.messageResult = @"open";
        [presenter presentViewController:compose animated:YES completion:nil];
        return @YES;
    }
    // Read-only: iOS gives apps no API to set system volume or the ringer.
    if ([operation isEqualToString:@"sound.status"]) {
        AVAudioSession *session = AVAudioSession.sharedInstance;
        if (!self.observingVolume) {
            self.observingVolume = YES;
            [session addObserver:self forKeyPath:@"outputVolume" options:0 context:NULL];
            [NSNotificationCenter.defaultCenter addObserverForName:AVAudioSessionRouteChangeNotification
                object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) { berrry_native_changed(); }];
        }
        NSMutableArray *outputs = [NSMutableArray array];
        for (AVAudioSessionPortDescription *port in session.currentRoute.outputs) [outputs addObject:port.portName ?: port.portType];
        return @{@"volume":@(session.outputVolume), @"route":[outputs componentsJoinedByString:@" + "]};
    }
    if ([operation isEqualToString:@"battery.level"]) {
        UIDevice.currentDevice.batteryMonitoringEnabled = YES;
        float level = UIDevice.currentDevice.batteryLevel;
        return level < 0 ? nil : @((int)lroundf(level * 100));
    }
    if ([operation isEqualToString:@"device.model"]) return UIDevice.currentDevice.model;
    if ([operation isEqualToString:@"clipboard.get"]) return UIPasteboard.generalPasteboard.string ?: @"";
    if ([operation isEqualToString:@"clipboard.set"]) { UIPasteboard.generalPasteboard.string = text; return @YES; }
    if ([operation isEqualToString:@"openUrl"]) {
        NSURL *url = [NSURL URLWithString:text];
        if (![@[@"https", @"http", @"mailto", @"tel", @"sms"] containsObject:url.scheme.lowercaseString]) return @NO;
        [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil]; return @YES;
    }
    // iOS has no API to list or launch apps by id. The drawer offers a fixed
    // catalog of URL schemes and shows the ones canOpenURL reports installed;
    // every scheme here must also be in LSApplicationQueriesSchemes (project.yml).
    if ([operation isEqualToString:@"apps.list"]) {
        NSMutableArray *installed = [NSMutableArray array];
        for (NSArray *app in BerrryAppCatalog()) {
            NSURL *url = [NSURL URLWithString:app[1]];
            if ([UIApplication.sharedApplication canOpenURL:url]) [installed addObject:@{@"label":app[0], @"url":app[1]}];
        }
        return installed;
    }
    if ([operation isEqualToString:@"apps.open"]) {
        BOOL known = NO;
        for (NSArray *app in BerrryAppCatalog()) if ([app[1] isEqualToString:text]) known = YES;
        NSURL *url = known ? [NSURL URLWithString:text] : nil;
        if (!url) return @NO;
        [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil]; return @YES;
    }
    if ([operation isEqualToString:@"share"]) {
        UIViewController *presenter = [self presenter];
        if (!presenter || !text.length) return @NO;
        UIActivityViewController *sheet = [[UIActivityViewController alloc] initWithActivityItems:@[text] applicationActivities:nil];
        // iPad presents the sheet as a popover, which needs an anchor.
        sheet.popoverPresentationController.sourceView = presenter.view;
        sheet.popoverPresentationController.sourceRect = CGRectMake(CGRectGetMidX(presenter.view.bounds), CGRectGetMidY(presenter.view.bounds), 1, 1);
        sheet.popoverPresentationController.permittedArrowDirections = 0;
        [presenter presentViewController:sheet animated:YES completion:nil];
        return @YES;
    }
    if ([operation isEqualToString:@"web.tabs.create"]) return @([self createTab:text]);
    if ([operation isEqualToString:@"web.tabs.active"]) return @(self.activeTab);
    if ([operation isEqualToString:@"web.tabs.list"]) {
        NSMutableArray *list = [NSMutableArray array];
        for (NSNumber *identifier in [self.tabs.allKeys sortedArrayUsingSelector:@selector(compare:)]) {
            WKWebView *web = self.tabs[identifier];
            [list addObject:@{@"id":identifier, @"title":web.title ?: @"", @"url":web.URL.absoluteString ?: @""}];
        }
        return list;
    }
    if ([operation isEqualToString:@"web.tabs.switch"]) {
        if (self.tabs[first]) self.activeTab = [first integerValue];
        [self layoutWeb]; return nil;
    }
    if ([operation isEqualToString:@"web.tabs.close"]) {
        WKWebView *web = self.tabs[first];
        [web stopLoading]; [web removeFromSuperview]; [self.tabs removeObjectForKey:first];
        if (self.activeTab == [first integerValue]) self.activeTab = self.tabs.allKeys.firstObject.integerValue;
        [self layoutWeb]; return nil;
    }
    if ([operation isEqualToString:@"web.setRect"] && args.count == 4) {
        CGFloat scale = self.canvas.contentScaleFactor;
        self.webRect = CGRectMake([args[0] doubleValue]/scale, [args[1] doubleValue]/scale,
                                 [args[2] doubleValue]/scale, [args[3] doubleValue]/scale);
        [self layoutWeb]; return nil;
    }
    // Android's separate height hint is superseded by the full rectangle.
    if ([operation isEqualToString:@"web.setViewHeight"]) return nil;
    if ([operation isEqualToString:@"web.show"]) {
        self.webVisible = YES; [self layoutWeb]; return nil;
    }
    if ([operation isEqualToString:@"web.hide"]) { self.webVisible = NO; [self layoutWeb]; return nil; }
    if ([operation isEqualToString:@"web.load"]) {
        if (!self.web) self.activeTab = [self createTab:@""];
        [self load:text in:self.web]; [self layoutWeb]; return nil;
    }
    if ([operation isEqualToString:@"web.url"]) return self.web.URL.absoluteString ?: @"";
    if ([operation isEqualToString:@"web.title"]) return self.web.title ?: @"";
    if ([operation isEqualToString:@"web.ready"]) return @(self.web != nil);
    if ([operation isEqualToString:@"web.loading"]) return @(self.web.loading);
    if ([operation isEqualToString:@"web.back"]) { [self.web goBack]; return nil; }
    if ([operation isEqualToString:@"web.forward"]) { [self.web goForward]; return nil; }
    if ([operation isEqualToString:@"web.scrollBy"]) {
        UIScrollView *scroll = self.web.scrollView;
        CGFloat maximum = MAX(0, scroll.contentSize.height - scroll.bounds.size.height);
        CGFloat y = MIN(maximum, MAX(0, scroll.contentOffset.y + [first doubleValue]/self.canvas.contentScaleFactor));
        [scroll setContentOffset:CGPointMake(scroll.contentOffset.x, y) animated:NO]; return nil;
    }
    if ([operation isEqualToString:@"web.commitText"]) {
        NSData *json = [NSJSONSerialization dataWithJSONObject:@[text] options:0 error:nil];
        NSString *literal = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
        [self.web evaluateJavaScript:[NSString stringWithFormat:@"document.execCommand('insertText',false,(%@)[0])", literal] completionHandler:nil]; return nil;
    }
    if ([operation isEqualToString:@"web.deleteSurrounding"]) {
        [self.web evaluateJavaScript:@"document.execCommand('delete',false,null)" completionHandler:nil]; return nil;
    }
    if ([operation isEqualToString:@"web.sendKey"] && args.count >= 2 && [args[1] boolValue]) {
        // Physical keyboard input normally goes straight to WKWebView. This is
        // the widget's explicit Enter forwarding path while canvas has focus.
        if ([first integerValue] == 65293 || [first integerValue] == 13) {
            [self.web evaluateJavaScript:@"(()=>{let e=document.activeElement;if(e&&e.form)e.form.requestSubmit();else document.execCommand('insertText',false,'\\n')})()" completionHandler:nil];
        }
        return nil;
    }
    return nil;
}
- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)navigation { berrry_native_changed(); }
- (void)webView:(WKWebView *)web didStartProvisionalNavigation:(WKNavigation *)navigation { berrry_native_changed(); }
- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (error.code == NSURLErrorCancelled) return;
    NSString *message = [[error.localizedDescription stringByReplacingOccurrencesOfString:@"&" withString:@"&amp;"] stringByReplacingOccurrencesOfString:@"<" withString:@"&lt;"];
    [web loadHTMLString:[NSString stringWithFormat:@"<meta name='viewport' content='width=device-width'><h2>Could not load page</h2><p>%@</p>",message] baseURL:nil];
    berrry_native_changed();
}
- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decision {
    NSString *scheme = action.request.URL.scheme.lowercaseString;
    decision([@[@"http", @"https", @"about"] containsObject:scheme] ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}
- (WKWebView *)webView:(WKWebView *)web createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    if (!action.targetFrame) {
        self.activeTab = [self createTab:action.request.URL.absoluteString];
        [self layoutWeb]; berrry_native_changed();
    }
    return nil;
}
@end
