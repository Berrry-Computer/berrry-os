#import <XCTest/XCTest.h>
#include "quickjs.h"

// env.http's iOS hook (Runtime.m). Not in Runtime.h: the engine reaches it
// through the BerrryHost table.
JSValue berrry_ios_http(JSContext *ctx, int argc, JSValueConst *argv);

// Records requests to the fake host and answers them with an empty 200.
static NSMutableArray<NSURLRequest *> *seen;
@interface BerrryHttpRecorder : NSURLProtocol
@end
@implementation BerrryHttpRecorder
+ (BOOL)canInitWithRequest:(NSURLRequest *)request {
    return [request.URL.host isEqualToString:@"berrry-http-test.invalid"];
}
+ (NSURLRequest *)canonicalRequestForRequest:(NSURLRequest *)request { return request; }
- (void)startLoading {
    @synchronized (seen) { [seen addObject:self.request]; }
    NSHTTPURLResponse *response = [[NSHTTPURLResponse alloc] initWithURL:self.request.URL
        statusCode:200 HTTPVersion:@"HTTP/1.1" headerFields:@{}];
    [self.client URLProtocol:self didReceiveResponse:response cacheStoragePolicy:NSURLCacheStorageNotAllowed];
    [self.client URLProtocolDidFinishLoading:self];
}
- (void)stopLoading {}
@end

@interface HttpTests : XCTestCase
@end

@implementation HttpTests
- (void)setUp { seen = [NSMutableArray array]; [NSURLProtocol registerClass:BerrryHttpRecorder.class]; }
- (void)tearDown { [NSURLProtocol unregisterClass:BerrryHttpRecorder.class]; }

// env.http(url, opts) with no callback is fire-and-forget, as on Kindle and
// Android: the request is still sent, with its options.
- (void)testHttpWithoutCallbackStillSends {
    JSRuntime *rt = JS_NewRuntime();
    JSContext *ctx = JS_NewContext(rt);
    JSValue args[2];
    args[0] = JS_NewString(ctx, "http://berrry-http-test.invalid/ping");
    args[1] = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, args[1], "method", JS_NewString(ctx, "POST"));
    JS_SetPropertyStr(ctx, args[1], "body", JS_NewString(ctx, "hello"));
    JSValue result = berrry_ios_http(ctx, 2, args);
    XCTAssertTrue(JS_IsUndefined(result));
    JS_FreeValue(ctx, args[0]); JS_FreeValue(ctx, args[1]);

    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5];
    while (deadline.timeIntervalSinceNow > 0) {
        @synchronized (seen) { if (seen.count) break; }
        [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
    }
    // Let the completion's main-queue block run (it must not touch JS).
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.2]];
    @synchronized (seen) {
        XCTAssertEqual(seen.count, 1u);
        XCTAssertEqualObjects(seen.firstObject.HTTPMethod, @"POST");
    }
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
}
@end
