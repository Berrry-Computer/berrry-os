#ifndef NET_H
#define NET_H

#include <android_native_app_glue.h>

typedef struct {
    int status;         /* HTTP status code (0 on error) */
    char *body;         /* response body (malloc'd, caller frees) */
    int body_len;
    char *error;        /* error string (malloc'd, or NULL) */
} NetResponse;

typedef void (*net_callback_t)(NetResponse *resp, void *userdata);

/* Must call once before net_request */
void net_init(struct android_app* app);

/* Async HTTP request — callback fires on the calling thread via net_pump.
 * binary: read the body as raw bytes (body_len is exact, may hold NULs);
 * otherwise it is read as text lines. */
void net_request(const char *url, const char *method,
                 const char *headers,   /* "Key: Val\nKey2: Val2" or NULL */
                 const char *post_body, /* POST body or NULL */
                 int binary,
                 net_callback_t cb, void *userdata);

/* Call from main loop to dispatch completed responses. Returns number dispatched. */
int net_pump(void);

void net_destroy(void);

#endif
