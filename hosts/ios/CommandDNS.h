#ifndef BERRRY_COMMAND_DNS_H
#define BERRRY_COMMAND_DNS_H
#include "CommandIO.h"
#ifdef __cplusplus
extern "C" {
#endif
// Resolve on the calling worker thread, polling cancellation every 25 ms.
// Address pointers are borrowed only for the callback. Return nonzero from
// receive to stop; that error is returned unchanged. No callbacks outlive this
// function. family is AF_UNSPEC, AF_INET, or AF_INET6; port is host byte order.
// Returns POSIX errors: ENOENT unknown name, EHOSTUNREACH resolver failure,
// ECANCELED cancellation. Does not fabricate canonical DNS names.
typedef int (*BerrryDNSAddress)(const struct sockaddr *, socklen_t, void *);
int berrry_dns_lookup(const char *name, size_t length, int family, unsigned short port,
                      BerrryDNSAddress receive, void *receiver,
                      BerrryIOCancelled cancelled, void *context);
#ifdef __cplusplus
}
#endif
#endif
