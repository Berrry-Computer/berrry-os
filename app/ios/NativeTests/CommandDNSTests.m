#import <XCTest/XCTest.h>
#import "../CommandDNS.h"
#include <arpa/inet.h>
#include <errno.h>

typedef struct { int count, family; unsigned short port; int failure; } Addresses;
static int addressReceived(const struct sockaddr *address, socklen_t length, void *context) {
    Addresses *state = context;
    state->count++;
    state->family = address->sa_family;
    if (address->sa_family == AF_INET && length >= sizeof(struct sockaddr_in))
        state->port = ntohs(((const struct sockaddr_in *)address)->sin_port);
    else if (address->sa_family == AF_INET6 && length >= sizeof(struct sockaddr_in6))
        state->port = ntohs(((const struct sockaddr_in6 *)address)->sin6_port);
    return state->failure;
}
static int cancelDNS(void *context) { int *checks = context; return --*checks <= 0; }
@interface CommandDNSTests : XCTestCase
@end
@implementation CommandDNSTests
- (void)testLocalhostAddressFamiliesAndPort {
    for (int family = AF_INET; family <= AF_INET6; family += AF_INET6 - AF_INET) {
        Addresses state = {0};
        XCTAssertEqual(berrry_dns_lookup("localhost", 9, family, 43123, addressReceived, &state, NULL, NULL), 0);
        XCTAssertGreaterThan(state.count, 0);
        XCTAssertEqual(state.family, family);
        XCTAssertEqual(state.port, 43123);
    }
}
- (void)testCancellationBeforeAndAfterSchedulingThenRecovery {
    for (int stop = 1; stop <= 2; ++stop) {
        for (int i = 0; i < 20; ++i) {
            Addresses state = {0}; int checks = stop;
            XCTAssertEqual(berrry_dns_lookup("berrry-cancel.invalid", 21, AF_UNSPEC, 443,
                addressReceived, &state, cancelDNS, &checks), ECANCELED);
            XCTAssertEqual(state.count, 0);
        }
    }
    Addresses state = {0};
    XCTAssertEqual(berrry_dns_lookup("localhost", 9, AF_INET, 80, addressReceived, &state, NULL, NULL), 0);
    XCTAssertGreaterThan(state.count, 0);
}
- (void)testReceiverFailureAndInvalidArguments {
    Addresses state = {.failure = EPIPE};
    XCTAssertEqual(berrry_dns_lookup("localhost", 9, AF_UNSPEC, 80, addressReceived, &state, NULL, NULL), EPIPE);
    XCTAssertEqual(state.count, 1);
    XCTAssertEqual(berrry_dns_lookup("bad\0name", 8, AF_UNSPEC, 0, addressReceived, &state, NULL, NULL), EINVAL);
    XCTAssertEqual(berrry_dns_lookup("localhost", 9, AF_UNIX, 0, addressReceived, &state, NULL, NULL), EINVAL);
}
@end
