#import <XCTest/XCTest.h>
#import "../CommandIO.h"
#import "../ThreadDirectory.h"
#include <sys/un.h>
#include <sys/socket.h>
#include <unistd.h>
#include <fcntl.h>
#include <signal.h>
#include <stdatomic.h>
#include <errno.h>
#include <arpa/inet.h>
#include <poll.h>

typedef struct { atomic_bool entered, cancelled; } IOState;
static int ioCancelled(void *context) {
    IOState *state = context;
    atomic_store(&state->entered, true);
    return atomic_load(&state->cancelled);
}
static int cancelConnecting(void *context) {
    int *checks = context;
    return ++*checks >= 4;
}
static int cancelUnixConnection(void *context) { return --*(int *)context == 0; }
@interface CommandIOTests : XCTestCase
@end
@implementation CommandIOTests
- (void)testUnixConnectionCancellationFlagsAndRecovery {
    XCTestExpectation *finished = [self expectationWithDescription:@"Unix connect restores flags and recovers after cancellation"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        XCTAssertEqual(pthread_chdir_np(NSTemporaryDirectory().fileSystemRepresentation), 0);
        struct sockaddr_un address = {0}; address.sun_len = sizeof(address); address.sun_family = AF_UNIX;
        strlcpy(address.sun_path, NSUUID.UUID.UUIDString.UTF8String, sizeof(address.sun_path));
        int listener = socket(AF_UNIX, SOCK_STREAM, 0);
        XCTAssertGreaterThanOrEqual(listener, 3);
        if (listener >= 3) {
            XCTAssertEqual(bind(listener, (struct sockaddr *)&address, sizeof(address)), 0);
            XCTAssertEqual(listen(listener, 4), 0);
            XCTAssertEqual(fcntl(listener, F_SETFL, O_NONBLOCK), 0);
            for (int mode = 0; mode < 3; ++mode) {
                int fd = socket(AF_UNIX, SOCK_STREAM, 0), remaining = mode;
                int flags = fcntl(fd, F_GETFL);
                int result = berrry_io_connect(fd, (struct sockaddr *)&address, sizeof(address), -1,
                                              mode ? cancelUnixConnection : NULL, &remaining);
                XCTAssertEqual(result, mode ? ECANCELED : 0);
                XCTAssertEqual(fcntl(fd, F_GETFL), flags);
                close(fd);
                int peer = accept(listener, NULL, NULL);
                if (mode == 1) { XCTAssertEqual(peer, -1); XCTAssertEqual(errno, EAGAIN); }
                else { XCTAssertGreaterThanOrEqual(peer, 3); if (peer >= 3) { char byte; XCTAssertEqual(read(peer, &byte, 1), 0); } }
                if (peer >= 0) close(peer);
            }
            close(listener); XCTAssertEqual(unlink(address.sun_path), 0);
            int fd = socket(AF_UNIX, SOCK_STREAM, 0), flags = fcntl(fd, F_GETFL);
            XCTAssertEqual(berrry_io_connect(fd, (struct sockaddr *)&address, sizeof(address), -1, NULL, NULL), ENOENT);
            XCTAssertEqual(fcntl(fd, F_GETFL), flags); close(fd);
        }
        pthread_fchdir_np(-1); [finished fulfill];
    });
    [self waitForExpectations:@[finished] timeout:5];
}
- (void)testPipeDataEOFBrokenWriteAndSignalPreservation {
    int signals[] = {SIGINT, SIGTERM, SIGHUP, SIGPIPE, SIGQUIT, SIGWINCH, SIGIO};
    struct sigaction before[7];
    for (int i = 0; i < 7; i++) XCTAssertEqual(sigaction(signals[i], NULL, &before[i]), 0);
    int pair[2]; XCTAssertEqual(pipe(pair), 0);
    int flags = fcntl(pair[1], F_GETFL), noSignal = fcntl(pair[1], F_GETNOSIGPIPE);
    size_t count = 0;
    XCTAssertEqual(berrry_io_write(pair[1], "hello", 5, &count, NULL, NULL), 0);
    XCTAssertEqual(count, 5);
    char bytes[16];
    XCTAssertEqual(berrry_io_read(pair[0], bytes, sizeof(bytes), &count, NULL, NULL), 0);
    XCTAssertEqual(count, 5);
    XCTAssertEqual(memcmp(bytes, "hello", 5), 0);
    // Darwin adds an internal sticky bit after any ordinary pipe write.
    int publicFlags = O_NONBLOCK | O_APPEND | O_ASYNC | O_ACCMODE;
    XCTAssertEqual(fcntl(pair[1], F_GETFL) & publicFlags, flags & publicFlags);
    XCTAssertEqual(fcntl(pair[1], F_GETNOSIGPIPE), noSignal);
    close(pair[0]);
    XCTAssertEqual(berrry_io_write(pair[1], "x", 1, &count, NULL, NULL), EPIPE);
    XCTAssertEqual(count, 0);
    XCTAssertEqual(fcntl(pair[1], F_GETNOSIGPIPE), noSignal);
    close(pair[1]);
    XCTAssertEqual(pipe(pair), 0); close(pair[1]);
    XCTAssertEqual(berrry_io_read(pair[0], bytes, sizeof(bytes), &count, NULL, NULL), 0);
    XCTAssertEqual(count, 0); close(pair[0]);
    for (int i = 0; i < 7; i++) {
        struct sigaction after;
        XCTAssertEqual(sigaction(signals[i], NULL, &after), 0);
        XCTAssertTrue(after.sa_handler == before[i].sa_handler);
        XCTAssertEqual(after.sa_flags, before[i].sa_flags);
        XCTAssertEqual(after.sa_mask, before[i].sa_mask);
    }
}
- (void)testBlockedSocketReadAndWriteCancellation {
    for (int writeMode = 0; writeMode < 2; writeMode++) {
        int pair[2]; XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), 0);
        int flags = fcntl(pair[0], F_GETFL), noSignal = fcntl(pair[0], F_GETNOSIGPIPE);
        if (writeMode) {
            char fill[4096]; memset(fill, 'x', sizeof(fill));
            XCTAssertEqual(fcntl(pair[0], F_SETFL, flags | O_NONBLOCK), 0);
            while (send(pair[0], fill, sizeof(fill), MSG_DONTWAIT) > 0) {}
            XCTAssertTrue(errno == EAGAIN || errno == EWOULDBLOCK);
            XCTAssertEqual(fcntl(pair[0], F_SETFL, flags), 0);
        }
        IOState *state = calloc(1, sizeof(*state));
        atomic_init(&state->entered, false); atomic_init(&state->cancelled, false);
        XCTestExpectation *finished = [self expectationWithDescription:@"Blocked I/O cooperatively cancels"];
        int fd = pair[0];
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            char byte = 'x'; size_t count = 99;
            int result = writeMode ? berrry_io_write(fd, &byte, 1, &count, ioCancelled, state)
                                   : berrry_io_read(fd, &byte, 1, &count, ioCancelled, state);
            XCTAssertEqual(result, ECANCELED); XCTAssertEqual(count, 0);
            [finished fulfill];
        });
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:2];
        while (!atomic_load(&state->entered) && deadline.timeIntervalSinceNow > 0)
            [NSThread sleepForTimeInterval:0.001];
        XCTAssertTrue(atomic_load(&state->entered));
        atomic_store(&state->cancelled, true);
        [self waitForExpectations:@[finished] timeout:2];
        XCTAssertEqual(fcntl(pair[0], F_GETFL), flags);
        XCTAssertEqual(fcntl(pair[0], F_GETNOSIGPIPE), noSignal);
        close(pair[0]); close(pair[1]); free(state);
    }
}
- (void)testConnectionTimeoutAndCancellationWithFullLocalBacklog {
    int listener = socket(AF_INET, SOCK_STREAM, 0);
    XCTAssertGreaterThanOrEqual(listener, 3); if (listener < 3) return;
    struct sockaddr_in address = {0}; address.sin_len = sizeof(address);
    address.sin_family = AF_INET; address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    XCTAssertEqual(bind(listener, (struct sockaddr *)&address, sizeof(address)), 0);
    XCTAssertEqual(listen(listener, 1), 0);
    socklen_t length = sizeof(address);
    XCTAssertEqual(getsockname(listener, (struct sockaddr *)&address, &length), 0);
    int filling[64], used = 0;
    BOOL full = NO;
    // Keep established connections unaccepted until another handshake stalls.
    for (; used < 64 && !full;) {
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        if (fd < 3) break;
        filling[used++] = fd;
        XCTAssertEqual(fcntl(fd, F_SETFL, O_NONBLOCK), 0);
        int result = connect(fd, (struct sockaddr *)&address, length);
        XCTAssertTrue(result == 0 || errno == EINPROGRESS);
        struct pollfd item = {fd, POLLOUT, 0};
        full = poll(&item, 1, 50) == 0;
    }
    XCTAssertTrue(full, @"Local listen queue must be full to test stalled connects");
    if (full) for (int mode = 0; mode < 2; mode++) {
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        int flags = fcntl(fd, F_GETFL), checks = 0;
        int result = berrry_io_connect(fd, (struct sockaddr *)&address, length,
                                      mode ? -1 : 0.05, mode ? cancelConnecting : NULL, &checks);
        XCTAssertEqual(result, mode ? ECANCELED : ETIMEDOUT);
        XCTAssertEqual(fcntl(fd, F_GETFL), flags);
        if (mode) XCTAssertGreaterThanOrEqual(checks, 4);
        close(fd); // Required even after a timed-out or cancelled handshake.
    }
    for (int i = 0; i < used; i++) close(filling[i]);
    close(listener);
}
- (void)testInvalidDescriptorsAndAlreadyCancelled {
    char byte; size_t count = 9;
    XCTAssertEqual(berrry_io_read(0, &byte, 1, &count, NULL, NULL), EINVAL);
    XCTAssertEqual(count, 0);
    XCTAssertEqual(berrry_io_write(1, "x", 1, &count, NULL, NULL), EINVAL);
    IOState state; atomic_init(&state.entered, false); atomic_init(&state.cancelled, true);
    int pair[2]; XCTAssertEqual(pipe(pair), 0);
    XCTAssertEqual(berrry_io_write(pair[1], "x", 1, &count, ioCancelled, &state), ECANCELED);
    XCTAssertEqual(count, 0); close(pair[0]); close(pair[1]);
}
@end
