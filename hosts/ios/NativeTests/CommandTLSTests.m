#import <XCTest/XCTest.h>
#import "../CommandTLS.h"
#include <errno.h>

@interface CommandTLSTests : XCTestCase
@end
@implementation CommandTLSTests
- (void)testUntrustedServerCannotBecomeItsOwnTrustAnchor {
    NSString *path = [[NSBundle bundleForClass:self.class] pathForResource:@"untrusted-server" ofType:@"der"];
    NSData *certificate = [NSData dataWithContentsOfFile:path];
    XCTAssertGreaterThan(certificate.length, 0); if (!certificate.length) return;
    const unsigned char *certificates[] = {certificate.bytes};
    size_t lengths[] = {certificate.length};
    const unsigned char host[] = "berrry.invalid";
    XCTAssertEqual(berrry_tls_verify_chain(host, sizeof(host) - 1, certificates, lengths, 1), EACCES);
}
- (void)testMalformedChainAndMissingIdentityFailClosed {
    const unsigned char invalid[] = {1, 2, 3};
    const unsigned char *certificates[] = {invalid};
    size_t lengths[] = {sizeof(invalid)};
    const unsigned char host[] = "berrry.invalid";
    XCTAssertEqual(berrry_tls_verify_chain(host, sizeof(host) - 1, certificates, lengths, 1), EACCES);
    XCTAssertEqual(berrry_tls_verify_chain(host, sizeof(host) - 1, certificates, lengths, 0), EINVAL);
    XCTAssertEqual(berrry_tls_verify_chain(NULL, 0, certificates, lengths, 1), EINVAL);
    const unsigned char nulHost[] = "berrry.invalid\0other";
    XCTAssertEqual(berrry_tls_verify_chain(nulHost, sizeof(nulHost) - 1, certificates, lengths, 1), EINVAL);
}
@end
