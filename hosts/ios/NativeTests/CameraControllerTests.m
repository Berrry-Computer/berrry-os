#import <XCTest/XCTest.h>
#import <ImageIO/ImageIO.h>
#import <AVFoundation/AVFoundation.h>
#import "../CameraController.h"
@interface CameraSessionFixture : NSObject
@end
@implementation CameraSessionFixture
- (BOOL)isRunning { return YES; }
- (void)stopRunning {}
@end
@interface ExposureDeviceFixture : NSObject
@property(nonatomic) float bias, maximum;
@end
@implementation ExposureDeviceFixture
- (BOOL)lockForConfiguration:(NSError **)error { return YES; }
- (void)unlockForConfiguration {}
- (float)minExposureTargetBias { return -self.maximum; }
- (float)maxExposureTargetBias { return self.maximum; }
- (BOOL)hasFlash { return YES; }
- (void)setExposureTargetBias:(float)value completionHandler:(void (^)(CMTime))completion { self.bias = value; }
@end
@interface QRMetadataFixture : NSObject
@property(nonatomic,copy) NSString *type, *stringValue;
@end
@implementation QRMetadataFixture
@end
@interface BerrryCameraController (Testing)
- (void)applyExposure;
- (void)metadataOutput:(AVCaptureMetadataOutput *)output didOutputMetadataObjects:(NSArray *)objects fromConnection:(AVCaptureConnection *)connection;
- (void)captureOutput:(AVCapturePhotoOutput *)output didFinishCaptureForResolvedSettings:(AVCaptureResolvedPhotoSettings *)settings error:(NSError *)error;
@end
@interface CameraControllerTests : XCTestCase
@end
@implementation CameraControllerTests
- (void)testQRDeliveryIgnoresOldOutputsAndInterruptedSessions {
    BerrryCameraController *camera = [[BerrryCameraController alloc] initWithDirectory:NSTemporaryDirectory()];
    dispatch_queue_t queue = [camera valueForKey:@"queue"];
    AVCaptureMetadataOutput *output = [AVCaptureMetadataOutput new];
    QRMetadataFixture *qr = [QRMetadataFixture new];
    qr.type = AVMetadataObjectTypeQRCode; qr.stringValue = @"https://example.com/qr";
    dispatch_sync(queue, ^{
        [camera setValue:output forKey:@"metadataOutput"];
        [camera setValue:@{@"state":@"ready"} forKey:@"status"];
        [camera metadataOutput:output didOutputMetadataObjects:@[qr] fromConnection:nil];
    });
    XCTAssertEqualObjects(camera.status[@"qr"], qr.stringValue);
    NSDictionary *first = camera.status;
    dispatch_sync(queue, ^{ [camera metadataOutput:output didOutputMetadataObjects:@[qr] fromConnection:nil]; });
    XCTAssertEqual(camera.status, first); // Same payload does not request another frame.
    qr.stringValue = @"second";
    dispatch_sync(queue, ^{
        [camera metadataOutput:[AVCaptureMetadataOutput new] didOutputMetadataObjects:@[qr] fromConnection:nil];
    });
    XCTAssertEqualObjects(camera.status[@"qr"], @"https://example.com/qr");
    dispatch_sync(queue, ^{
        [camera setValue:@{@"state":@"interrupted"} forKey:@"status"];
        [camera metadataOutput:output didOutputMetadataObjects:@[qr] fromConnection:nil];
    });
    XCTAssertEqualObjects(camera.status[@"state"], @"interrupted");
    [camera stop]; dispatch_sync(queue, ^{});
    dispatch_sync(queue, ^{ [camera metadataOutput:output didOutputMetadataObjects:@[qr] fromConnection:nil]; });
    XCTAssertEqualObjects(camera.status[@"qr"], @"");
    XCTAssertEqualObjects(camera.status[@"state"], @"idle");
}
- (void)testInterruptionSurvivesSettingsAndCaptureCompletion {
    BerrryCameraController *camera = [[BerrryCameraController alloc] initWithDirectory:NSTemporaryDirectory()];
    dispatch_queue_t queue = [camera valueForKey:@"queue"];
    CameraSessionFixture *session = [CameraSessionFixture new];
    dispatch_sync(queue, ^{ [camera setValue:session forKey:@"session"]; });
    [NSNotificationCenter.defaultCenter postNotificationName:AVCaptureSessionWasInterruptedNotification object:session];
    dispatch_sync(queue, ^{});
    XCTAssertEqualObjects(camera.status[@"state"], @"interrupted");
    [camera setFlash:YES];
    [camera captureOutput:nil didFinishCaptureForResolvedSettings:nil error:nil];
    dispatch_sync(queue, ^{});
    XCTAssertEqualObjects(camera.status[@"state"], @"interrupted");
    XCTAssertEqualObjects(camera.status[@"flash"], @YES);
    [NSNotificationCenter.defaultCenter postNotificationName:AVCaptureSessionInterruptionEndedNotification object:session];
    dispatch_sync(queue, ^{});
    XCTAssertEqualObjects(camera.status[@"state"], @"ready");
    [camera stop]; dispatch_sync(queue, ^{});
    [camera captureOutput:nil didFinishCaptureForResolvedSettings:nil error:nil];
    dispatch_sync(queue, ^{});
    XCTAssertEqualObjects(camera.status[@"state"], @"idle");
}
- (void)testExposurePreferenceSurvivesDeviceReplacement {
    BerrryCameraController *camera = [[BerrryCameraController alloc] initWithDirectory:NSTemporaryDirectory()];
    dispatch_queue_t queue = [camera valueForKey:@"queue"];
    [camera setExposure:2.5]; dispatch_sync(queue, ^{});
    ExposureDeviceFixture *first = [ExposureDeviceFixture new]; first.maximum = 1.5;
    dispatch_sync(queue, ^{ [camera setValue:first forKey:@"device"]; [camera applyExposure]; });
    XCTAssertEqualWithAccuracy(first.bias, 1.5, 0.001);
    ExposureDeviceFixture *second = [ExposureDeviceFixture new]; second.maximum = 3;
    dispatch_sync(queue, ^{ [camera setValue:second forKey:@"device"]; [camera applyExposure]; });
    XCTAssertEqualWithAccuracy(second.bias, 2.5, 0.001);
    [camera setExposure:NAN]; dispatch_sync(queue, ^{});
    XCTAssertEqualWithAccuracy(second.bias, 2.5, 0.001);
}
- (void)testMissingCameraAndStop {
#if TARGET_OS_SIMULATOR
    BerrryCameraController *camera = [[BerrryCameraController alloc] initWithDirectory:NSTemporaryDirectory()];
    [camera start];
    NSPredicate *failed = [NSPredicate predicateWithBlock:^BOOL(id object, NSDictionary *bindings) {
        return [camera.status[@"state"] isEqual:@"error"];
    }];
    [self expectationForPredicate:failed evaluatedWithObject:camera handler:nil];
    [self waitForExpectationsWithTimeout:5 handler:nil];
    XCTAssertEqualObjects(camera.status[@"error"], @"Camera unavailable");
    [camera capture]; // An unavailable camera must not enqueue a capture.
    [camera stop];
    [self expectationForPredicate:[NSPredicate predicateWithBlock:^BOOL(id object, NSDictionary *bindings) {
        return [camera.status[@"state"] isEqual:@"idle"];
    }] evaluatedWithObject:camera handler:nil];
    [self waitForExpectationsWithTimeout:5 handler:nil];
    XCTAssertEqualObjects(camera.status[@"capturing"], @NO);
#else
    XCTSkip(@"No-camera behavior is tested on the simulator");
#endif
}
- (void)testPhotoStorageOrientationUniqueNamesAndInvalidData {
    NSString *directory = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    UIGraphicsImageRendererFormat *format = [UIGraphicsImageRendererFormat defaultFormat]; format.scale = 1;
    UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:CGSizeMake(30, 20) format:format];
    UIImage *image = [renderer imageWithActions:^(UIGraphicsImageRendererContext *context) {
        [UIColor.redColor setFill]; UIRectFill(CGRectMake(0, 0, 30, 20));
    }];
    NSMutableData *data = [NSMutableData data];
    CGImageDestinationRef destination = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)data, CFSTR("public.jpeg"), 1, nil);
    CGImageDestinationAddImage(destination, image.CGImage, (__bridge CFDictionaryRef)@{(__bridge NSString *)kCGImagePropertyOrientation:@6});
    XCTAssertTrue(CGImageDestinationFinalize(destination)); CFRelease(destination);
    @try {
        NSError *error = nil;
        NSString *first = [BerrryCameraController savePhotoData:data directory:directory error:&error];
        XCTAssertNotNil(first); XCTAssertNil(error);
        UIImage *saved = [UIImage imageWithContentsOfFile:first];
        XCTAssertEqual(saved.imageOrientation, UIImageOrientationUp);
        XCTAssertEqualWithAccuracy(saved.size.width, 20, 0.01);
        XCTAssertEqualWithAccuracy(saved.size.height, 30, 0.01);
        NSString *second = [BerrryCameraController savePhotoData:data directory:directory error:&error];
        XCTAssertNotEqualObjects(first, second);
        XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:first]);
        NSString *mono = [BerrryCameraController savePhotoData:data directory:directory monochrome:YES error:&error];
        UIImage *grayImage = [UIImage imageWithContentsOfFile:mono];
        XCTAssertNotNil(grayImage);
        unsigned char pixel[4] = {0};
        CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
        CGContextRef sample = CGBitmapContextCreate(pixel, 1, 1, 8, 4, rgb, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
        CGContextDrawImage(sample, CGRectMake(0,0,1,1), grayImage.CGImage);
        CGContextRelease(sample); CGColorSpaceRelease(rgb);
        XCTAssertEqualWithAccuracy(pixel[0], pixel[1], 2);
        XCTAssertEqualWithAccuracy(pixel[1], pixel[2], 2);
        XCTAssertGreaterThan(pixel[0], 10); XCTAssertLessThan(pixel[0], 245);
        XCTAssertNil([BerrryCameraController savePhotoData:[@"invalid" dataUsingEncoding:NSUTF8StringEncoding] directory:directory error:&error]);
        XCTAssertNotNil(error);
        XCTAssertEqual([NSFileManager.defaultManager contentsOfDirectoryAtPath:directory error:nil].count, 3);
    } @finally { [NSFileManager.defaultManager removeItemAtPath:directory error:nil]; }
}
@end
