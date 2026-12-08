#import <XCTest/XCTest.h>
#import "../TerminalSession.h"
#import "../CommandLinux.h"
#import "../Runtime.h"
#include <mach/mach.h>
#include <stdatomic.h>
#include <unistd.h>

// `linux` / `agy` in the GPL flavor (BERRRY_LINUXKIT=1), typed into a Berrry
// terminal. Skipped without LinuxkitEmbedded.framework or without a guest root
// in Documents/linux/alpine (tools/ios/prepare-linuxkit-rootfs.sh). Never signs
// in: `agy` with no arguments is stopped at its login menu with Ctrl-C.
// Timings, peak footprint and JS-thread latency go to the log and to
// Documents/linux/probe-results.log (afcclient pulls it).
@interface LinuxkitCommandTests : XCTestCase
@property(nonatomic, copy) NSString *directory;
@end

static _Atomic uint64_t peakFootprint;
static _Atomic int sampling;
static _Atomic uint64_t jsMaxLatencyUs, jsSamples, jsMissed;

static uint64_t footprint(void) {
    task_vm_info_data_t info;
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) != KERN_SUCCESS) return 0;
    return info.phys_footprint;
}

@implementation LinuxkitCommandTests
- (void)setUp {
    if (!BerrryLinuxkitAvailable()) XCTSkip(@"LinuxkitEmbedded.framework is not bundled");
    if (![NSFileManager.defaultManager fileExistsAtPath:[BerrryLinuxRoot() stringByAppendingPathComponent:@"meta.db"]])
        XCTSkip(@"no guest root in Documents/linux/alpine");
    BerrryRegisterLinuxCommands();
    NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:
                      [@"linux-" stringByAppendingString:NSUUID.UUID.UUIDString]];
    [NSFileManager.defaultManager createDirectoryAtPath:path withIntermediateDirectories:YES attributes:nil error:nil];
    self.directory = path.stringByResolvingSymlinksInPath;
}
- (void)tearDown {
    if (self.directory) [NSFileManager.defaultManager removeItemAtPath:self.directory error:nil];
}

- (void)note:(NSString *)line {
    NSLog(@"LKPROBE %@", line);
    NSString *log = [BerrryLinuxRoot().stringByDeletingLastPathComponent stringByAppendingPathComponent:@"probe-results.log"];
    if (![NSFileManager.defaultManager fileExistsAtPath:log])
        [NSFileManager.defaultManager createFileAtPath:log contents:nil attributes:nil];
    NSFileHandle *out = [NSFileHandle fileHandleForWritingAtPath:log];
    [out seekToEndOfFile];
    [out writeData:[[NSString stringWithFormat:@"%@ %@\n", NSDate.date, line] dataUsingEncoding:NSUTF8StringEncoding]];
    [out closeFile];
}

// Footprint every 50 ms; JS-thread round trip (berrry_save) every second.
- (void)startSampling {
    atomic_store(&peakFootprint, footprint());
    atomic_store(&jsMaxLatencyUs, 0); atomic_store(&jsSamples, 0); atomic_store(&jsMissed, 0);
    atomic_store(&sampling, 1);
    [NSThread detachNewThreadWithBlock:^{
        while (atomic_load(&sampling)) {
            uint64_t now = footprint(), peak = atomic_load(&peakFootprint);
            if (now > peak) atomic_store(&peakFootprint, now);
            usleep(50000);
        }
    }];
    [NSThread detachNewThreadWithBlock:^{
        while (atomic_load(&sampling)) {
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            uint64_t start = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
            berrry_save(^{ dispatch_semaphore_signal(done); });
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) != 0) {
                atomic_fetch_add(&jsMissed, 1);
            } else {
                uint64_t us = (clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - start) / 1000;
                if (us > atomic_load(&jsMaxLatencyUs)) atomic_store(&jsMaxLatencyUs, us);
                atomic_fetch_add(&jsSamples, 1);
            }
            usleep(1000000);
        }
    }];
}
- (NSString *)stopSampling {
    atomic_store(&sampling, 0);
    return [NSString stringWithFormat:@"peak_footprint=%.0fMB js_rtt_max=%.1fms js_samples=%llu js_missed=%llu",
            atomic_load(&peakFootprint) / 1048576.0, atomic_load(&jsMaxLatencyUs) / 1000.0,
            atomic_load(&jsSamples), atomic_load(&jsMissed)];
}

- (BerrryTerminalSession *)terminal {
    BerrryTerminalSession *terminal = [[BerrryTerminalSession alloc] initWithDirectory:self.directory];
    [terminal resizeColumns:120 rows:40];
    [self read:terminal until:@"\r\n$ " timeout:5];
    return terminal;
}
- (NSString *)read:(BerrryTerminalSession *)terminal until:(NSString *)needle timeout:(NSTimeInterval)timeout {
    NSMutableData *data = [NSMutableData data];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
    NSString *text = @"";
    do {
        [terminal pump];
        char bytes[4096]; ssize_t count;
        while ((count = read(terminal.clientFD, bytes, sizeof(bytes))) > 0)
            [data appendBytes:bytes length:count];
        text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
        NSString *plain = [text stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@""
                                                             options:NSLiteralSearch range:NSMakeRange(0, text.length)];
        if ([plain containsString:needle]) return text;
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
    } while (deadline.timeIntervalSinceNow > 0);
    return nil;
}
- (void)send:(NSString *)text terminal:(BerrryTerminalSession *)terminal {
    NSData *data = [text dataUsingEncoding:NSUTF8StringEncoding];
    XCTAssertEqual(write(terminal.clientFD, data.bytes, data.length), (ssize_t)data.length);
}
// Types a command, waits for the prompt; returns output, logs the wall time.
- (NSString *)timed:(NSString *)label command:(NSString *)command terminal:(BerrryTerminalSession *)terminal
           timeout:(NSTimeInterval)timeout {
    CFAbsoluteTime start = CFAbsoluteTimeGetCurrent();
    [self send:[command stringByAppendingString:@"\r"] terminal:terminal];
    NSString *output = [self read:terminal until:@"\r\n$ " timeout:timeout];
    double wall = CFAbsoluteTimeGetCurrent() - start;
    NSString *tail = [[output ?: @"<timeout>" stringByReplacingOccurrencesOfString:@"\r" withString:@""]
                      stringByReplacingOccurrencesOfString:@BERRRY_TERMINAL_PROMPT_RESET withString:@""];
    if (tail.length > 160) tail = [tail substringFromIndex:tail.length - 160];
    tail = [tail stringByReplacingOccurrencesOfString:@"\n" withString:@" | "];
    [self note:[NSString stringWithFormat:@"%@ wall=%.2fs footprint_now=%.0fMB out=[%@]", label, wall,
                footprint() / 1048576.0, tail]];
    return output;
}

// Cold = the first run in this process (the first `linux` boots the guest
// kernel); then warm repeats of each agy subcommand.
- (void)testAgyTimings {
    [self note:[NSString stringWithFormat:@"start footprint=%.0fMB", footprint() / 1048576.0]];
    [self startSampling];
    BerrryTerminalSession *terminal = [self terminal];
    NSString *output = [self timed:@"boot+echo" command:@"linux echo guest-up" terminal:terminal timeout:120];
    XCTAssertTrue([output containsString:@"guest-up"], @"%@", output);
    [self timed:@"uname" command:@"linux uname -a" terminal:terminal timeout:60];
    for (NSString *args in @[@"--version", @"--help", @"models"]) {
        for (int i = 1; i <= 3; i++) {
            output = [self timed:[NSString stringWithFormat:@"agy %@ #%d", args, i]
                         command:[@"agy " stringByAppendingString:args] terminal:terminal timeout:180];
            XCTAssertNotNil(output);
        }
    }
    [self note:[@"agy subcommands: " stringByAppendingString:[self stopSampling]]];
}

// Plain `agy`: time to the login menu, then Ctrl-C back to the prompt.
- (void)testAgyStartToLoginMenu {
    [self startSampling];
    BerrryTerminalSession *terminal = [self terminal];
    for (int i = 1; i <= 2; i++) {
        CFAbsoluteTime start = CFAbsoluteTimeGetCurrent();
        [self send:@"agy\r" terminal:terminal];
        NSString *output = [self read:terminal until:@"login method" timeout:240];
        double toMenu = CFAbsoluteTimeGetCurrent() - start;
        [self note:[NSString stringWithFormat:@"agy start #%d to_login_menu=%@", i,
                    output ? [NSString stringWithFormat:@"%.2fs", toMenu] : @"TIMEOUT(240s)"]];
        XCTAssertNotNil(output);
        start = CFAbsoluteTimeGetCurrent();
        NSString *back = nil;
        for (int k = 0; k < 6 && !back; k++) {
            [self send:@"\x03" terminal:terminal];
            back = [self read:terminal until:@"\r\n$ " timeout:5];
        }
        if (!back) {   // last resort: cancel the job the way the terminal's Stop does
            [self send:@"\x1b" terminal:terminal];
            back = [self read:terminal until:@"$ " timeout:20];
        }
        [self note:[NSString stringWithFormat:@"agy start #%d ctrl-c_to_prompt=%@", i,
                    back ? [NSString stringWithFormat:@"%.2fs", CFAbsoluteTimeGetCurrent() - start] : @"NO PROMPT"]];
        XCTAssertNotNil(back);
    }
    [self note:[@"agy start: " stringByAppendingString:[self stopSampling]]];
}
@end
