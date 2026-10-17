#include "CommandDNS.h"
#include <CFNetwork/CFNetwork.h>
#include <netdb.h>
#include <netinet/in.h>
#include <errno.h>
#include <string.h>

typedef struct { Boolean done; CFStreamError error; } Resolution;
static void resolved(CFHostRef host, CFHostInfoType type, const CFStreamError *error, void *info) {
    (void)host; (void)type;
    Resolution *state = info;
    if (error) state->error = *error;
    state->done = true;
}
static int resolverError(CFStreamError error) {
    if (!error.error) return 0;
    if (error.domain == kCFStreamErrorDomainNetDB &&
        (error.error == EAI_NONAME || error.error == EAI_NODATA)) return ENOENT;
    if (error.domain == kCFStreamErrorDomainPOSIX) return (int)error.error;
    return EHOSTUNREACH;
}
int berrry_dns_lookup(const char *name, size_t length, int family, unsigned short port,
                      BerrryDNSAddress receive, void *receiver,
                      BerrryIOCancelled cancelled, void *context) {
    if (!name || !length || length > 253 || memchr(name, 0, length) || !receive ||
        (family != AF_UNSPEC && family != AF_INET && family != AF_INET6)) return EINVAL;
    if (cancelled && cancelled(context)) return ECANCELED;
    CFStringRef text = CFStringCreateWithBytes(NULL, (const UInt8 *)name, length, kCFStringEncodingUTF8, false);
    if (!text) return EINVAL;
    CFHostRef host = CFHostCreateWithName(NULL, text);
    CFRelease(text);
    if (!host) return ENOMEM;
    Resolution state = {0};
    CFHostClientContext client = {0, &state, NULL, NULL, NULL};
    if (!CFHostSetClient(host, resolved, &client)) { CFRelease(host); return ENOMEM; }
    CFRunLoopRef loop = CFRunLoopGetCurrent();
    CFStringRef mode = CFSTR("com.berrry.command-dns");
    CFHostScheduleWithRunLoop(host, loop, mode);
    int result = 0;
    if (!CFHostStartInfoResolution(host, kCFHostAddresses, &state.error))
        result = resolverError(state.error) ?: EHOSTUNREACH;
    while (!result) {
        if (cancelled && cancelled(context)) { result = ECANCELED; break; }
        if (state.done) { result = resolverError(state.error); break; }
        CFRunLoopRunInMode(mode, 0.025, true);
    }
    if (!result) {
        Boolean known = false;
        CFArrayRef addresses = CFHostGetAddressing(host, &known);
        size_t count = 0;
        if (known && addresses) for (CFIndex i = 0; i < CFArrayGetCount(addresses); ++i) {
            if (cancelled && cancelled(context)) { result = ECANCELED; break; }
            CFDataRef data = CFArrayGetValueAtIndex(addresses, i);
            CFIndex size = CFDataGetLength(data);
            struct sockaddr_storage address = {0};
            if (size < (CFIndex)sizeof(struct sockaddr) || size > (CFIndex)sizeof(address)) continue;
            memcpy(&address, CFDataGetBytePtr(data), size);
            if (family != AF_UNSPEC && address.ss_family != family) continue;
            if (address.ss_family == AF_INET && size >= (CFIndex)sizeof(struct sockaddr_in))
                ((struct sockaddr_in *)&address)->sin_port = htons(port);
            else if (address.ss_family == AF_INET6 && size >= (CFIndex)sizeof(struct sockaddr_in6))
                ((struct sockaddr_in6 *)&address)->sin6_port = htons(port);
            else continue;
            ++count;
            result = receive((const struct sockaddr *)&address, (socklen_t)size, receiver);
            if (result) break;
        }
        if (!result && !count) result = ENOENT;
    }
    // Detach the stack context before cancelling; cancellation can notify the client.
    CFHostSetClient(host, NULL, NULL);
    CFHostCancelInfoResolution(host, kCFHostAddresses);
    CFHostUnscheduleFromRunLoop(host, loop, mode);
    CFRelease(host);
    return result;
}
