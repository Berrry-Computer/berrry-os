/* Shared between claude_host.c and claude_http.c. Not a public API. */
#ifndef CLAUDE_HOST_INTERNAL_H
#define CLAUDE_HOST_INTERNAL_H

#include "claude_host.h"
#include "quickjs.h"

/* One queued event for the JS loop. */
typedef struct ClaudeEvent {
    struct ClaudeEvent *next;
    int kind;          /* EV_* */
    int id;
    int sub;           /* per kind */
    int status;
    char *text;        /* error message / url */
    uint8_t *data;     /* payload (malloc'd), NULL for EOF */
    size_t len;
    char **headers;    /* fetch response: name, value pairs (malloc'd) */
    int nheaders;
} ClaudeEvent;

enum { EV_FETCH = 1, EV_STDIN, EV_TTY, EV_CHILD };
enum { FETCH_RESPONSE = 1, FETCH_DATA, FETCH_END, FETCH_ERROR };

#define CLAUDE_MAX_FETCH 64

typedef struct ClaudeFetch ClaudeFetch;

struct ClaudeHost {
    ClaudeHostConfig cfg;
    const ClaudePlatform *pf;
    JSRuntime *rt;
    JSContext *ctx;
    JSValue host, dispatch, loop;
    ClaudeEvent *head, *tail;
    int pending;          /* native ops keeping the loop alive (ref/unref, fetches) */
    int exiting, cancelled, exit_code;
    int stdin_started;
    double start_ms;
    int pid;
    /* fetches by slot */
    ClaudeFetch *fetches[CLAUDE_MAX_FETCH];
    int next_sid;
    /* unhandled rejections waiting for the end of the macrotask */
    JSValue rejections;   /* array of [promise, reason] */
    long interrupt_count;
    char *cwd;            /* process.cwd(): paths resolve against it */
    int next_watch;
    /* .qbc with ROM atoms mapped by map_file (CLAUDE_QBC_MMAP=1) */
    const uint8_t *rom_map;
    size_t rom_len;
    unsigned long long rom_dev, rom_ino;
};

void claude_event_push(ClaudeHost *h, ClaudeEvent *e);
ClaudeEvent *claude_event_new(int kind, int id, int sub);

/* claude_http.c */
void claude_fetch_start(ClaudeHost *h, int fid, const char *url, const char *method,
                        char **headers, int nheaders, const uint8_t *body, size_t blen,
                        const char *redirect, double timeout_ms);
void claude_fetch_abort(ClaudeHost *h, int fid);
void claude_fetch_net(ClaudeHost *h, int sid, int kind, const void *p, size_t n, const char *error);
/* earliest fetch deadline (mono ms) or -1; fires timeouts that are due */
double claude_fetch_timeouts(ClaudeHost *h);
void claude_fetch_close_all(ClaudeHost *h);

#endif
