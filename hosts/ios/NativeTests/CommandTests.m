#import <XCTest/XCTest.h>
#import <ios_system/ios_system.h>

static NSString *readOutput(FILE *stream) {
    fflush(stream);
    rewind(stream);
    NSMutableData *data = [NSMutableData data];
    char buffer[4096];
    size_t count;
    while ((count = fread(buffer, 1, sizeof(buffer), stream)))
        [data appendBytes:buffer length:count];
    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

@interface CommandTests : XCTestCase
@end
@implementation CommandTests
- (void)testNativeCommandsAndPipelineInApp {
    XCTestExpectation *finished = [self expectationWithDescription:@"Local commands finish"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        static const char session[] = "berrry-command-test";
        FILE *input = tmpfile(), *output = tmpfile(), *errors = tmpfile();
        XCTAssertTrue(input && output && errors);
        if (!input || !output || !errors) {
            if (input) fclose(input);
            if (output) fclose(output);
            if (errors) fclose(errors);
            [finished fulfill]; return;
        }
        ios_switchSession(session);
        ios_setContext(session);
        ios_setStreams(input, output, errors);
        joinMainThread = true;
        XCTAssertTrue(ios_executable("echo"));
        XCTAssertEqual(ios_system("echo hello-ipad | cat"), 0);
        XCTAssertEqualObjects(readOutput(output), @"hello-ipad\n");
        XCTAssertEqualObjects(readOutput(errors), @"");
        ftruncate(fileno(output), 0); rewind(output);
        XCTAssertEqual(ios_system("echo hello-ipad | js -e 'print(readStdin().trim().toUpperCase())' | cat"), 0);
        XCTAssertEqualObjects(readOutput(output), @"HELLO-IPAD\n");
        // writeStdout is bytes only; a string gets an error that names print().
        ftruncate(fileno(output), 0); rewind(output);
        XCTAssertEqual(ios_system("js -e 'try{writeStdout(\"x\")}catch(e){print(e.name+\": \"+e.message)}'"), 0);
        XCTAssertTrue([readOutput(output) hasPrefix:@"TypeError: writeStdout takes an ArrayBuffer; for text use print()"], @"%@", readOutput(output));
        NSString *wasm =[[NSBundle bundleForClass:self.class] pathForResource:@"copy" ofType:@"wasm"];
        XCTAssertNotNil(wasm);
        if (wasm) {
            ftruncate(fileno(output), 0); rewind(output);
            NSString *pipeline = [NSString stringWithFormat:@"echo wasm-ipad | js -e 'print(readStdin().trim().toUpperCase())' | wasm3 '%@' | cat", wasm];
            XCTAssertEqual(ios_system(pipeline.UTF8String), 0);
            XCTAssertEqualObjects(readOutput(output), @"WASM-IPAD\n");
            XCTAssertEqualObjects(readOutput(errors), @"");
            // A valid module without a WASI entry point must fail without
            // crashing the app. Also verify a subsequent command still runs.
            NSString *missingStart = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID.UUID.UUIDString stringByAppendingString:@".wasm"]];
            const unsigned char emptyModule[] = {0, 97, 115, 109, 1, 0, 0, 0};
            XCTAssertTrue([[NSData dataWithBytes:emptyModule length:sizeof(emptyModule)] writeToFile:missingStart atomically:YES]);
            NSString *invalidCommand = [NSString stringWithFormat:@"wasm3 '%@'", missingStart];
            XCTAssertEqual(ios_system(invalidCommand.UTF8String), 1);
            XCTAssertTrue([readOutput(errors) containsString:@"_start"]);
            [[NSFileManager defaultManager] removeItemAtPath:missingStart error:nil];
            XCTAssertEqual(ios_system("echo still-alive"), 0);
        }
        XCTAssertEqual(ios_system("js -e 'throw new Error(\"intentional\")'"), 1);
        XCTAssertTrue([readOutput(errors) containsString:@"intentional"]);
        XCTAssertEqual(ios_system("berrry-command-that-does-not-exist"), 127);
        XCTAssertTrue([readOutput(errors) containsString:@"command not found"]);
        ios_closeSession(session);
        fclose(input); fclose(output); fclose(errors);
        [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:15];
}
@end
