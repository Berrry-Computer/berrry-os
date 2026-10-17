#import "CommandTLS.h"
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <errno.h>

__attribute__((visibility("default"), used))
int berrry_tls_verify_chain(const unsigned char *host, size_t hostLength,
                            const unsigned char *const *certificates,
                            const size_t *lengths, size_t count) {
    @autoreleasepool {
        if (!host || !hostLength || hostLength > 253 || !certificates || !lengths || !count || count > 64)
            return EINVAL;
        NSString *hostname = [[NSString alloc] initWithBytes:host length:hostLength encoding:NSUTF8StringEncoding];
        if (!hostname || [hostname rangeOfString:@"\0"].location != NSNotFound) return EINVAL;
        NSMutableArray *chain = [NSMutableArray arrayWithCapacity:count];
        for (size_t i = 0; i < count; i++) {
            if (!certificates[i] || !lengths[i] || lengths[i] > 1024 * 1024) return EINVAL;
            NSData *data = [NSData dataWithBytes:certificates[i] length:lengths[i]];
            SecCertificateRef certificate = SecCertificateCreateWithData(NULL, (__bridge CFDataRef)data);
            if (!certificate) return EACCES;
            [chain addObject:CFBridgingRelease(certificate)];
        }
        SecPolicyRef policy = SecPolicyCreateSSL(true, (__bridge CFStringRef)hostname);
        if (!policy) return EACCES;
        SecTrustRef trust = NULL;
        OSStatus status = SecTrustCreateWithCertificates((__bridge CFArrayRef)chain, policy, &trust);
        CFRelease(policy);
        if (status != errSecSuccess || !trust) return EACCES;
        status = SecTrustSetNetworkFetchAllowed(trust, false);
        BOOL trusted = status == errSecSuccess && SecTrustEvaluateWithError(trust, NULL);
        CFRelease(trust);
        return trusted ? 0 : EACCES;
    }
}
