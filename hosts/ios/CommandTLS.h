#ifndef BERRRY_COMMAND_TLS_H
#define BERRRY_COMMAND_TLS_H
#include <stddef.h>
// Validate a server chain and its DNS name against iOS system trust. DER blobs
// are borrowed for this synchronous call; no network fetching or custom trust
// anchors are enabled. Returns 0 only on successful trust evaluation.
int berrry_tls_verify_chain(const unsigned char *host, size_t hostLength,
                            const unsigned char *const *certificates,
                            const size_t *lengths, size_t count);
#endif
