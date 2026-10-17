#import "MapTestFixture.h"
#if DEBUG
// Registered only for UUID-scoped UI test runs. Exercises the real NSURLSession
// and widget rendering path without depending on public map servers.
@interface BerrryMapTestProtocol : NSURLProtocol
@end
@implementation BerrryMapTestProtocol
+ (BOOL)canInitWithRequest:(NSURLRequest *)request {
    return [@[@"overpass-api.de", @"nominatim.openstreetmap.org"] containsObject:request.URL.host];
}
+ (NSURLRequest *)canonicalRequestForRequest:(NSURLRequest *)request { return request; }
- (void)startLoading {
    id result;
    if ([self.request.URL.host isEqual:@"nominatim.openstreetmap.org"]) {
        result = @[@{@"lat":@"40.7590", @"lon":@"-73.9840", @"display_name":@"Fixture Square, Test City"}];
    } else {
        result = @{@"elements":@[
            @{@"type":@"way", @"id":@1, @"tags":@{@"highway":@"primary", @"name":@"Fixture Avenue"},
              @"geometry":@[@{@"lat":@40.748, @"lon":@-73.9855}, @{@"lat":@40.768, @"lon":@-73.9855}]},
            @{@"type":@"way", @"id":@2, @"tags":@{@"highway":@"secondary", @"name":@"Fixture Street"},
              @"geometry":@[@{@"lat":@40.758, @"lon":@-73.996}, @{@"lat":@40.758, @"lon":@-73.976}]},
            @{@"type":@"way", @"id":@3, @"tags":@{@"leisure":@"park", @"name":@"Fixture Park"},
              @"geometry":@[@{@"lat":@40.759, @"lon":@-73.984}, @{@"lat":@40.762, @"lon":@-73.984},
                            @{@"lat":@40.762, @"lon":@-73.980}, @{@"lat":@40.759, @"lon":@-73.980},
                            @{@"lat":@40.759, @"lon":@-73.984}]}
        ]};
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
    NSHTTPURLResponse *response = [[NSHTTPURLResponse alloc] initWithURL:self.request.URL statusCode:200 HTTPVersion:@"HTTP/1.1" headerFields:@{@"Content-Type":@"application/json"}];
    [self.client URLProtocol:self didReceiveResponse:response cacheStoragePolicy:NSURLCacheStorageNotAllowed];
    [self.client URLProtocol:self didLoadData:data];
    [self.client URLProtocolDidFinishLoading:self];
}
- (void)stopLoading {}
@end
#endif
void BerrryInstallMapTestFixture(void) {
#if DEBUG
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    if ([[NSUUID alloc] initWithUUIDString:env[@"BERRRY_TEST_RUN"] ?: @""] && [env[@"BERRRY_MAP_FIXTURE"] isEqual:@"1"])
        [NSURLProtocol registerClass:BerrryMapTestProtocol.class];
#endif
}
