#import "CameraController.h"
#import "Runtime.h"
#import <AVFoundation/AVFoundation.h>
#import <math.h>

@interface BerrryCameraPreview : UIView
@end
@implementation BerrryCameraPreview
+ (Class)layerClass { return AVCaptureVideoPreviewLayer.class; }
- (void)layoutSubviews {
    [super layoutSubviews];
    AVCaptureVideoPreviewLayer *layer = (id)self.layer;
    UIInterfaceOrientation orientation = self.window.windowScene.interfaceOrientation;
    if (orientation != UIInterfaceOrientationUnknown && layer.connection.isVideoOrientationSupported)
        layer.connection.videoOrientation = (AVCaptureVideoOrientation)orientation;
}
@end

@interface BerrryCameraController () <AVCapturePhotoCaptureDelegate, AVCaptureMetadataOutputObjectsDelegate>
@property(nonatomic,strong) BerrryCameraPreview *previewView;
@property(atomic,readwrite,copy) NSDictionary *status;
@property(nonatomic,copy) NSString *directory;
@property(nonatomic,strong) dispatch_queue_t queue;
@property(nonatomic,strong) AVCaptureSession *session;
@property(nonatomic,strong) AVCaptureDevice *device;
@property(nonatomic,strong) AVCapturePhotoOutput *output;
@property(nonatomic,strong) AVCaptureMetadataOutput *metadataOutput;
@property(nonatomic,copy) NSString *qrText;
@property(nonatomic) NSUInteger generation;
@property(nonatomic) AVCaptureDevicePosition position;
@property(nonatomic) BOOL flash, capturing;
@property(nonatomic) BOOL captureMonochrome;
@property(nonatomic) float exposureBias;
@property(nonatomic,copy) NSString *lastPath;
@end
@implementation BerrryCameraController
- (instancetype)initWithDirectory:(NSString *)directory {
    if ((self = [super init])) {
        _directory = [directory copy]; _position = AVCaptureDevicePositionBack;
        _queue = dispatch_queue_create("com.berrry.camera", DISPATCH_QUEUE_SERIAL);
        _previewView = [BerrryCameraPreview new];
        ((AVCaptureVideoPreviewLayer *)_previewView.layer).videoGravity = AVLayerVideoGravityResizeAspect;
        _status = @{@"state":@"idle"};
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(stop)
            name:UIApplicationDidEnterBackgroundNotification object:nil];
        for (NSString *name in @[AVCaptureSessionRuntimeErrorNotification, AVCaptureSessionWasInterruptedNotification, AVCaptureSessionInterruptionEndedNotification])
            [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(sessionNotification:) name:name object:nil];
    } return self;
}
- (UIView *)preview { return self.previewView; }
- (void)sessionNotification:(NSNotification *)notification {
    dispatch_async(self.queue, ^{
        if (notification.object != self.session) return;
        if ([notification.name isEqual:AVCaptureSessionInterruptionEndedNotification])
            [self publish:self.session.isRunning ? @"ready" : @"idle" error:nil];
        else if ([notification.name isEqual:AVCaptureSessionWasInterruptedNotification])
            [self publish:@"interrupted" error:@"Camera interrupted"];
        else [self publish:@"error" error:[notification.userInfo[AVCaptureSessionErrorKey] localizedDescription] ?: @"Camera stopped"];
    });
}
- (void)publish:(NSString *)state error:(NSString *)error {
    self.status = @{@"state":state, @"error":error ?: @"", @"path":self.lastPath ?: @"",
        @"front":@(self.position == AVCaptureDevicePositionFront), @"flash":@(self.flash),
        @"qr":self.qrText ?: @"", @"hasFlash":@(self.device.hasFlash), @"capturing":@(self.capturing)};
    dispatch_async(dispatch_get_main_queue(), ^{ berrry_native_changed(); });
}
- (void)closeSession {
    [self.session stopRunning];
    self.session = nil; self.device = nil; self.output = nil;
    self.metadataOutput = nil; self.qrText = nil;
    dispatch_async(dispatch_get_main_queue(), ^{ ((AVCaptureVideoPreviewLayer *)self.previewView.layer).session = nil; });
}
- (void)configure {
    [self closeSession];
    AVCaptureDevice *device = [AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera
        mediaType:AVMediaTypeVideo position:self.position];
    NSError *error = nil;
    AVCaptureDeviceInput *input = device ? [AVCaptureDeviceInput deviceInputWithDevice:device error:&error] : nil;
    if (!input) { [self publish:@"error" error:error.localizedDescription ?: @"Camera unavailable"]; return; }
    AVCaptureSession *session = [AVCaptureSession new];
    // Attach the preview while the session is still empty: that is cheap on
    // main. Attached after configuration it held main 330-530ms on an iPad
    // (the layer's connection forms there); now it forms on this queue.
    // This queue waits for main, never the reverse (nothing syncs onto it).
    dispatch_sync(dispatch_get_main_queue(), ^{ ((AVCaptureVideoPreviewLayer *)self.previewView.layer).session = session; });
    AVCapturePhotoOutput *output = [AVCapturePhotoOutput new];
    [session beginConfiguration]; session.sessionPreset = AVCaptureSessionPresetPhoto;
    if (![session canAddInput:input]) { [session commitConfiguration]; [self publish:@"error" error:@"Camera input unavailable"]; return; }
    [session addInput:input];
    if (![session canAddOutput:output]) { [session commitConfiguration]; [self publish:@"error" error:@"Photo capture unavailable"]; return; }
    [session addOutput:output];
    AVCaptureMetadataOutput *metadata = [AVCaptureMetadataOutput new];
    if ([session canAddOutput:metadata]) {
        [session addOutput:metadata];
        if ([metadata.availableMetadataObjectTypes containsObject:AVMetadataObjectTypeQRCode]) {
            metadata.metadataObjectTypes = @[AVMetadataObjectTypeQRCode];
            [metadata setMetadataObjectsDelegate:self queue:self.queue];
            self.metadataOutput = metadata;
        }
    }
    [session commitConfiguration];
    self.device = device; self.output = output; self.session = session;
    [self applyExposure];
    dispatch_async(dispatch_get_main_queue(), ^{ [self.previewView setNeedsLayout]; });
    [session startRunning];
    [self publish:session.isRunning ? @"ready" : @"error" error:session.isRunning ? nil : @"Camera could not start"];
}
- (void)metadataOutput:(AVCaptureMetadataOutput *)output didOutputMetadataObjects:(NSArray<__kindof AVMetadataObject *> *)objects fromConnection:(AVCaptureConnection *)connection {
    // Delivery is on the camera queue. Ignore callbacks queued by an old session.
    if (!output || output != self.metadataOutput || ![self.status[@"state"] isEqual:@"ready"]) return;
    for (AVMetadataObject *object in objects) {
        if (![object.type isEqual:AVMetadataObjectTypeQRCode]) continue;
        NSString *text = [(AVMetadataMachineReadableCodeObject *)object stringValue];
        if (!text.length || [text isEqual:self.qrText]) continue;
        self.qrText = text;
        [self publish:self.status[@"state"] error:self.status[@"error"]];
        break;
    }
}
- (void)start {
    if (UIApplication.sharedApplication.applicationState != UIApplicationStateActive) return;
    dispatch_async(self.queue, ^{
        if (self.session.isRunning || [self.status[@"state"] isEqual:@"permission"]) return;
        NSUInteger generation = ++self.generation;
        if (![AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera mediaType:AVMediaTypeVideo position:self.position]) {
            [self publish:@"error" error:@"Camera unavailable"]; return;
        }
        AVAuthorizationStatus permission = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
        if (permission == AVAuthorizationStatusNotDetermined) {
            [self publish:@"permission" error:nil];
            [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
                dispatch_async(self.queue, ^{
                    if (generation != self.generation) return;
                    if (granted) [self configure];
                    else [self publish:@"error" error:@"Camera permission denied"];
                });
            }];
        } else if (permission == AVAuthorizationStatusAuthorized) [self configure];
        else [self publish:@"error" error:@"Camera permission denied"];
    });
}
- (void)stop {
    dispatch_async(self.queue, ^{
        self.generation++; [self closeSession]; [self publish:@"idle" error:nil];
    });
}
- (void)flip {
    dispatch_async(self.queue, ^{
        if (!self.session.isRunning || self.capturing) return;
        AVCaptureDevicePosition next = self.position == AVCaptureDevicePositionBack ? AVCaptureDevicePositionFront : AVCaptureDevicePositionBack;
        if (![AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera mediaType:AVMediaTypeVideo position:next]) {
            [self publish:@"ready" error:@"Other camera unavailable"]; return;
        }
        self.position = next;
        [self configure];
    });
}
- (void)setFlash:(BOOL)enabled {
    dispatch_async(self.queue, ^{
        self->_flash = enabled;
        [self publish:self.status[@"state"] error:self.status[@"error"]];
    });
}
- (void)applyExposure {
    NSError *error = nil;
    if (!self.device || ![self.device lockForConfiguration:&error]) return;
    [self.device setExposureTargetBias:MAX(self.device.minExposureTargetBias, MIN(self.device.maxExposureTargetBias, self.exposureBias)) completionHandler:nil];
    [self.device unlockForConfiguration];
}
- (void)setExposure:(float)bias {
    if (!isfinite(bias)) return;
    dispatch_async(self.queue, ^{
        self.exposureBias = bias;
        [self applyExposure];
    });
}
- (void)capture {
    [self captureMonochrome:NO];
}
- (void)captureMonochrome:(BOOL)monochrome {
    UIInterfaceOrientation orientation = self.previewView.window.windowScene.interfaceOrientation;
    dispatch_async(self.queue, ^{
        if (!self.session.isRunning || self.capturing || ![self.status[@"state"] isEqual:@"ready"]) return;
        AVCapturePhotoSettings *settings = [AVCapturePhotoSettings photoSettingsWithFormat:@{AVVideoCodecKey:AVVideoCodecTypeJPEG}];
        AVCaptureFlashMode flash = self.flash && self.device.hasFlash ? AVCaptureFlashModeOn : AVCaptureFlashModeOff;
        if ([self.output.supportedFlashModes containsObject:@(flash)]) settings.flashMode = flash;
        AVCaptureConnection *connection = [self.output connectionWithMediaType:AVMediaTypeVideo];
        if (orientation != UIInterfaceOrientationUnknown && connection.isVideoOrientationSupported)
            connection.videoOrientation = (AVCaptureVideoOrientation)orientation;
        self.captureMonochrome = monochrome;
        self.capturing = YES; [self publish:@"ready" error:nil];
        [self.output capturePhotoWithSettings:settings delegate:self];
    });
}
- (void)focusAtPoint:(CGPoint)point {
    CGPoint devicePoint = [(AVCaptureVideoPreviewLayer *)self.previewView.layer captureDevicePointOfInterestForPoint:point];
    dispatch_async(self.queue, ^{
        NSError *error = nil;
        if (!self.device || ![self.device lockForConfiguration:&error]) return;
        if (self.device.focusPointOfInterestSupported && [self.device isFocusModeSupported:AVCaptureFocusModeAutoFocus]) {
            self.device.focusPointOfInterest = devicePoint; self.device.focusMode = AVCaptureFocusModeAutoFocus;
        }
        if (self.device.exposurePointOfInterestSupported && [self.device isExposureModeSupported:AVCaptureExposureModeContinuousAutoExposure]) {
            self.device.exposurePointOfInterest = devicePoint; self.device.exposureMode = AVCaptureExposureModeContinuousAutoExposure;
        }
        [self.device unlockForConfiguration];
    });
}
+ (NSString *)savePhotoData:(NSData *)data directory:(NSString *)directory error:(NSError **)error {
    return [self savePhotoData:data directory:directory monochrome:NO error:error];
}
+ (NSString *)savePhotoData:(NSData *)data directory:(NSString *)directory monochrome:(BOOL)monochrome error:(NSError **)error {
    UIImage *image = [UIImage imageWithData:data];
    if (!image) {
        if (error) *error = [NSError errorWithDomain:@"BerrryCamera" code:1 userInfo:@{NSLocalizedDescriptionKey:@"Invalid photo data"}];
        return nil;
    }
    if (monochrome) {
        CGColorSpaceRef space = CGColorSpaceCreateDeviceGray();
        size_t width = CGImageGetWidth(image.CGImage), height = CGImageGetHeight(image.CGImage);
        CGContextRef context = CGBitmapContextCreate(NULL, width, height, 8, 0, space, kCGImageAlphaNone);
        CGColorSpaceRelease(space);
        if (!context) {
            if (error) *error = [NSError errorWithDomain:@"BerrryCamera" code:2 userInfo:@{NSLocalizedDescriptionKey:@"Could not process photo"}];
            return nil;
        }
        CGContextDrawImage(context, CGRectMake(0, 0, width, height), image.CGImage);
        CGImageRef gray = CGBitmapContextCreateImage(context);
        image = [UIImage imageWithCGImage:gray scale:image.scale orientation:image.imageOrientation];
        CGImageRelease(gray); CGContextRelease(context);
    }
    UIGraphicsImageRendererFormat *format = [UIGraphicsImageRendererFormat defaultFormat];
    format.scale = 1; format.opaque = YES;
    // Drawing applies UIImage orientation, so shared bitmap viewers do not need EXIF support.
    UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:image.size format:format];
    NSData *jpeg = [renderer JPEGDataWithCompressionQuality:0.95 actions:^(UIGraphicsImageRendererContext *ctx) {
        [image drawInRect:(CGRect){CGPointZero,image.size}];
    }];
    if (![NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:error]) return nil;
    NSString *path = [directory stringByAppendingPathComponent:[NSUUID.UUID.UUIDString stringByAppendingPathExtension:@"jpg"]];
    return [jpeg writeToFile:path options:NSDataWritingAtomic error:error] ? path : nil;
}
- (void)captureOutput:(AVCapturePhotoOutput *)output didFinishProcessingPhoto:(AVCapturePhoto *)photo error:(NSError *)error {
    NSData *data = error ? nil : photo.fileDataRepresentation;
    dispatch_async(self.queue, ^{
        NSError *saveError = error;
        NSString *path = data ? [BerrryCameraController savePhotoData:data directory:self.directory monochrome:self.captureMonochrome error:&saveError] : nil;
        if (path) self.lastPath = path;
        [self publish:self.status[@"state"] error:saveError.localizedDescription ?: (path ? nil : @"Photo capture failed")];
    });
}
- (void)captureOutput:(AVCapturePhotoOutput *)output didFinishCaptureForResolvedSettings:(AVCaptureResolvedPhotoSettings *)settings error:(NSError *)error {
    dispatch_async(self.queue, ^{
        self.capturing = NO;
        [self publish:self.status[@"state"] error:error.localizedDescription ?: self.status[@"error"]];
    });
}
- (void)dealloc { [NSNotificationCenter.defaultCenter removeObserver:self]; [_session stopRunning]; }
@end
