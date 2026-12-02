#import <XCTest/XCTest.h>
#import <WebKit/WebKit.h>
#import "../NativeServices.h"


@interface NativeServicesTests : XCTestCase
@end
@implementation NativeServicesTests
- (void)testImportPresentationInstallsDismissalDelegate {
    UIViewController *presenter = UIApplication.sharedApplication.windows.firstObject.rootViewController;
    BerrryNativeServices *services = [[BerrryNativeServices alloc] initWithCanvas:presenter.view];
    XCTAssertEqualObjects([services perform:@"documents.import" arguments:@[[services perform:@"documents.directory" arguments:@[]]]], @YES);
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
    while (!presenter.presentedViewController && deadline.timeIntervalSinceNow > 0)
        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    UIDocumentPickerViewController *picker = (id)presenter.presentedViewController;
    [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:2]];
    XCTAssertNotNil(picker);
    XCTAssertEqual(picker.presentationController.delegate, services);
    XCTestExpectation *dismissed = [self expectationWithDescription:@"Import picker dismissed"];
    [presenter dismissViewControllerAnimated:NO completion:^{ [dismissed fulfill]; }];
    [self waitForExpectations:@[dismissed] timeout:5];
}
- (void)testDocumentSheetDismissalCancelsOnlyPendingSelection {
    BerrryNativeServices *services = [[BerrryNativeServices alloc] initWithCanvas:[UIView new]];
    [services setValue:@"pending" forKey:@"importDirectory"];
    [services setValue:@{@"state":@"picking"} forKey:@"documentStatus"];
    [(id<UIAdaptivePresentationControllerDelegate>)services presentationControllerDidDismiss:nil];
    XCTAssertEqualObjects([services perform:@"documents.status" arguments:@[]][@"state"], @"cancelled");
    XCTAssertNil([services valueForKey:@"importDirectory"]);
    for (NSString *state in @[@"copying", @"imported", @"error"]) {
        [services setValue:@{@"state":state} forKey:@"documentStatus"];
        [(id<UIAdaptivePresentationControllerDelegate>)services presentationControllerDidDismiss:nil];
        XCTAssertEqualObjects([services perform:@"documents.status" arguments:@[]][@"state"], state);
    }
}
- (void)testDocumentExportPresentsCopyPicker {
    UIWindow *window = UIApplication.sharedApplication.windows.firstObject;
    UIViewController *presenter = window.rootViewController;
    XCTAssertNotNil(presenter);
    BerrryNativeServices *services = [[BerrryNativeServices alloc] initWithCanvas:presenter.view];
    NSString *source = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID.UUID.UUIDString stringByAppendingString:@".txt"]];
    XCTAssertTrue([@"export fixture" writeToFile:source atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    XCTAssertEqualObjects([services perform:@"documents.export" arguments:@[source]], @YES);
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
    while (!presenter.presentedViewController && deadline.timeIntervalSinceNow > 0)
        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    XCTAssertTrue([presenter.presentedViewController isKindOfClass:UIDocumentPickerViewController.class]);
    XCTAssertEqualObjects([services perform:@"documents.export" arguments:@[source]], @NO);
    XCTestExpectation *dismissed = [self expectationWithDescription:@"Export picker dismissed"];
    [presenter dismissViewControllerAnimated:NO completion:^{ [dismissed fulfill]; }];
    [self waitForExpectations:@[dismissed] timeout:5];
    XCTAssertTrue([NSFileManager.defaultManager fileExistsAtPath:source]);
    [NSFileManager.defaultManager removeItemAtPath:source error:nil];
}
- (void)testDocumentImportCopiesWithoutReplacingAndHandlesCancellation {
    UIView *canvas = [UIView new];
    BerrryNativeServices *services = [[BerrryNativeServices alloc] initWithCanvas:canvas];
    NSString *root = [services perform:@"documents.directory" arguments:@[]];
    NSString *directory = [root stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    XCTAssertTrue([NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil]);
    NSString *source = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID.UUID.UUIDString stringByAppendingString:@".txt"]];
    NSData *contents = [@"portable document\n" dataUsingEncoding:NSUTF8StringEncoding];
    XCTAssertTrue([contents writeToFile:source atomically:YES]);
    NSMutableSet *paths = [NSMutableSet set];
    for (int i = 0; i < 2; i++) {
        [services setValue:directory forKey:@"importDirectory"];
        [(id<UIDocumentPickerDelegate>)services documentPicker:nil didPickDocumentsAtURLs:@[[NSURL fileURLWithPath:source]]];
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
        while ([[services perform:@"documents.status" arguments:@[]][@"state"] isEqual:@"copying"] && deadline.timeIntervalSinceNow > 0)
            [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        NSDictionary *status = [services perform:@"documents.status" arguments:@[]];
        XCTAssertEqualObjects(status[@"state"], @"imported");
        NSString *path = status[@"path"];
        XCTAssertNotNil(path);
        if (path) { [paths addObject:path]; XCTAssertEqualObjects([NSData dataWithContentsOfFile:path], contents); }
    }
    XCTAssertEqual(paths.count, 2u);
    XCTAssertEqualObjects([NSData dataWithContentsOfFile:source], contents);
    [(id<UIDocumentPickerDelegate>)services documentPickerWasCancelled:nil];
    XCTAssertEqualObjects([services perform:@"documents.status" arguments:@[]][@"state"], @"cancelled");
    XCTAssertEqualObjects([services perform:@"documents.import" arguments:@[NSTemporaryDirectory()]], @NO);
    XCTAssertEqualObjects([services perform:@"documents.export" arguments:@[directory]], @NO);
    XCTAssertEqualObjects([services perform:@"documents.export" arguments:@[source]], @NO); // no presenter
    [NSFileManager.defaultManager removeItemAtPath:source error:nil];
    [NSFileManager.defaultManager removeItemAtPath:directory error:nil];
}
- (void)testBrowserTabsGeometryHistoryAndClipboard {
    UIView *canvas = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 820, 1140)];
    canvas.contentScaleFactor = 2;
    BerrryNativeServices *services = [[BerrryNativeServices alloc] initWithCanvas:canvas];
    NSNumber *first = [services perform:@"web.tabs.create" arguments:@[@""]];
    [services perform:@"web.tabs.switch" arguments:@[first]];
    [services perform:@"web.setRect" arguments:@[@0,@100,@1640,@2000]];
    [services perform:@"frame.begin" arguments:@[]];
    [services perform:@"web.show" arguments:@[]];
    [services perform:@"frame.end" arguments:@[]];
    WKWebView *web = (WKWebView *)canvas.subviews.firstObject;
    XCTAssertEqualWithAccuracy(web.frame.origin.y, 50, 0.01);
    XCTAssertEqualWithAccuracy(web.frame.size.width, 820, 0.01);
    XCTAssertFalse(web.hidden);
    [services perform:@"web.load" arguments:@[@"about:blank"]];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
    while ((!web.URL || web.loading) && deadline.timeIntervalSinceNow > 0)
        [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
    XCTAssertEqualObjects([services perform:@"web.url" arguments:@[]], @"about:blank");
    XCTestExpectation *edited = [self expectationWithDescription:@"WebKit DOM is live"];
    [web evaluateJavaScript:@"document.title='Local fixture';document.body.innerHTML='<input id=field>';document.getElementById('field').focus()" completionHandler:^(id value, NSError *error) {
        XCTAssertNil(error); [edited fulfill];
    }];
    [self waitForExpectations:@[edited] timeout:5];
    [services perform:@"web.commitText" arguments:@[@"hello ' iPad"]];
    XCTestExpectation *typed = [self expectationWithDescription:@"Forwarded text"];
    [web evaluateJavaScript:@"document.getElementById('field').value" completionHandler:^(id value, NSError *error) {
        XCTAssertNil(error); XCTAssertEqualObjects(value, @"hello ' iPad"); [typed fulfill];
    }];
    [self waitForExpectations:@[typed] timeout:5];
    XCTAssertEqualObjects([services perform:@"web.title" arguments:@[]], @"Local fixture");
    NSNumber *second = [services perform:@"web.tabs.create" arguments:@[@""]];
    [services perform:@"web.tabs.switch" arguments:@[second]];
    XCTAssertTrue(web.hidden);
    XCTAssertEqual([(NSArray *)[services perform:@"web.tabs.list" arguments:@[]] count], 2);
    [services perform:@"web.tabs.close" arguments:@[second]];
    XCTAssertEqualObjects([services perform:@"web.tabs.active" arguments:@[]], first);
    XCTAssertFalse(web.hidden);
    [services perform:@"frame.begin" arguments:@[]];
    [services perform:@"frame.end" arguments:@[]];
    XCTAssertTrue(web.hidden); // Leaving browser cannot leave its overlay behind.
    [services perform:@"clipboard.set" arguments:@[@"Berrry clipboard test"]];
    XCTAssertEqualObjects([services perform:@"clipboard.get" arguments:@[]], @"Berrry clipboard test");
    UIPasteboard.generalPasteboard.string = @"";
}
@end
