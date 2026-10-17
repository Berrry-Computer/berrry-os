#import "LightController.h"
#import "Runtime.h"
#import <AVFoundation/AVFoundation.h>
#import <math.h>

@interface BerrryLightController ()
@property(nonatomic,strong) UIScreen *screen;
@property(nonatomic,strong) AVCaptureDevice *device;
@property(nonatomic) CGFloat previousBrightness;
@property(nonatomic) BOOL ownsBrightness, ownsTorch, pending;
@property(nonatomic) NSUInteger generation;
@property(nonatomic,copy) NSString *error;
@end

@implementation BerrryLightController
- (instancetype)initWithScreen:(UIScreen *)screen {
    if ((self = [super init])) {
        _screen = screen;
        _device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
        _applicationActive = ^BOOL { return UIApplication.sharedApplication.applicationState == UIApplicationStateActive; };
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(reset)
            name:UIApplicationDidEnterBackgroundNotification object:nil];
    }
    return self;
}
- (NSDictionary *)status {
    return @{@"available":@(self.device.hasTorch), @"on":@(self.device.torchActive),
             @"pending":@(self.pending), @"error":self.error ?: @""};
}
- (void)applyTorch:(BOOL)on {
    NSError *error = nil;
    if (![self.device lockForConfiguration:&error]) {
        self.error = error.localizedDescription ?: @"Torch unavailable";
        return;
    }
    if (on) {
        if (![self.device setTorchModeOnWithLevel:AVCaptureMaxAvailableTorchLevel error:&error])
            self.error = error.localizedDescription ?: @"Torch unavailable";
        else self.ownsTorch = YES;
    } else {
        self.device.torchMode = AVCaptureTorchModeOff;
        self.ownsTorch = NO;
    }
    [self.device unlockForConfiguration];
}
- (NSDictionary *)setTorch:(BOOL)on {
    self.error = nil;
    if (!on) {
        self.generation++; self.pending = NO;
        if (self.ownsTorch) [self applyTorch:NO];
        return self.status;
    }
    if (!self.device.hasTorch) { self.error = @"No torch on this device"; return self.status; }
    if (UIApplication.sharedApplication.applicationState != UIApplicationStateActive) {
        self.error = @"Open the app to use the torch"; return self.status;
    }
    AVAuthorizationStatus authorization = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
    if (authorization == AVAuthorizationStatusNotDetermined) {
        if (!self.pending) {
            self.pending = YES;
            NSUInteger generation = ++self.generation;
            __weak typeof(self) weakSelf = self;
            [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    typeof(self) self = weakSelf;
                    if (!self || generation != self.generation) return;
                    self.pending = NO;
                    if (granted) [self setTorch:YES];
                    else self.error = @"Camera permission denied";
                    berrry_native_changed();
                });
            }];
        }
    } else if (authorization == AVAuthorizationStatusAuthorized) {
        if (self.device.torchAvailable) [self applyTorch:YES];
        else self.error = @"Torch temporarily unavailable";
    } else self.error = @"Camera permission denied";
    return self.status;
}
- (BOOL)setBrightness:(double)level {
    if (level == -1) {
        if (self.ownsBrightness) self.screen.brightness = self.previousBrightness;
        self.ownsBrightness = NO;
        return YES;
    }
    if (!isfinite(level) || level < 0 || level > 1 ||
        !self.applicationActive()) return NO;
    if (!self.ownsBrightness) {
        self.previousBrightness = self.screen.brightness;
        self.ownsBrightness = YES;
    }
    self.screen.brightness = level;
    return YES;
}
- (void)reset {
    [self setTorch:NO];
    [self setBrightness:-1];
}
- (void)dealloc {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [self reset];
}
@end
