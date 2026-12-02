// System JavaScriptCore.framework vs QuickJS on the same Berrry workloads.
// Core lives in hosts/ios/JSBench/jsbench.c (shared with the Mac CLI). Each engine is
// its own test method so it can run in its own process (-only-testing) for clean
// footprint numbers. Results are printed as JSBENCH|... lines and attached to the
// xcresult (keepAlways).
#import <XCTest/XCTest.h>
#include <TargetConditionals.h>
#include "jsbench.h"

#ifndef JSBENCH_OPT
#define JSBENCH_OPT "?"
#endif

@interface JSEngineBenchTests : XCTestCase
@end

@implementation JSEngineBenchTests

- (void)runEngine:(const char *)engine {
    NSString *fx = [[NSBundle bundleForClass:[self class]] pathForResource:@"ios-jsbench-fixtures" ofType:nil];
    XCTAssertNotNil(fx, @"fixtures folder missing from test bundle");
    if (!fx) return;
#if TARGET_OS_SIMULATOR
    const char *plat = "sim";
#else
    const char *plat = "device";
#endif
    char label[128];
    snprintf(label, sizeof label, "%s-%s-qjsO%s", plat, engine, JSBENCH_OPT);
    int scale = 1;
    const char *sc = getenv("JSBENCH_SCALE");
    if (sc) scale = atoi(sc);
    size_t cap = 1 << 16;
    char *out = calloc(cap, 1);
    unsigned long long jt0 = 0, jx0 = 0;
    jsbench_jit_regions(&jt0, &jx0);
    snprintf(out, cap, "JSBENCH_ENV|%s|%s|jit_region_kb_before=%llu\n", label,
             [[NSProcessInfo processInfo].operatingSystemVersionString UTF8String], jt0 / 1024);
    int rc = jsbench_run(fx.fileSystemRepresentation, engine, label, scale, out, cap);
    NSString *s = [NSString stringWithUTF8String:out];
    printf("%s", out);
    fflush(stdout);
    for (NSString *line in [s componentsSeparatedByString:@"\n"])
        if (line.length) NSLog(@"%@", line);
    XCTAttachment *a = [XCTAttachment attachmentWithString:s];
    a.name = [NSString stringWithFormat:@"jsbench-%s.txt", label];
    a.lifetime = XCTAttachmentLifetimeKeepAlways;
    [self addAttachment:a];
    free(out);
    XCTAssertEqual(rc, 0, @"%@", s);
}

- (void)testJSC { [self runEngine:"jsc"]; }
- (void)testQuickJS { [self runEngine:"qjs"]; }

@end
