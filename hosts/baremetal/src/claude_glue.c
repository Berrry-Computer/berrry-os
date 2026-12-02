/* The bare-metal ClaudePlatform (engine/claude_host/claude_host.h): the
 * table, filled from the Zig side (claude_platform.zig exports every
 * bm_claude_* function), and the one entry point the terminal job calls on
 * its fiber. Kept in C so the struct layout is the compiler's, not a Zig
 * mirror of it. docs/baremetal-claude.md. */
#include "claude_host.h"

double bm_claude_now_ms(void);
double bm_claude_mono_ns(void);
int bm_claude_random(void *buf, size_t n);
long bm_claude_write_out(int fd, const void *p, size_t n);
int bm_claude_isatty(int fd);
void bm_claude_term_size(int *cols, int *rows);
void bm_claude_set_raw(int raw);
void bm_claude_stdin_start(ClaudeHost *h);
long bm_claude_stdin_read(void *p, size_t n);
int bm_claude_net_connect(ClaudeHost *h, int sid, const char *host, int port, int tls);
long bm_claude_net_write(int sid, const void *p, size_t n);
void bm_claude_net_close(int sid);
void bm_claude_wait(ClaudeHost *h, double timeout_ms);
int bm_claude_poll_interrupt(ClaudeHost *h);
int bm_claude_digest(const char *alg, const void *p, size_t n, uint8_t out[64]);
int bm_claude_hmac(const char *alg, const void *key, size_t klen, const void *p, size_t n, uint8_t out[64]);
int bm_claude_aes_ecb(int encrypt, const uint8_t *key, size_t klen, const uint8_t *in, uint8_t *out, size_t len);
int bm_claude_pbkdf2(const char *alg, const void *pass, size_t plen, const void *salt, size_t slen,
                     unsigned iterations, uint8_t *out, size_t outlen);
int bm_claude_zlib(int kind, const uint8_t *in, size_t n, uint8_t **out, size_t *outn);
double bm_claude_rss(void);
double bm_claude_totalmem(void);

static ClaudePlatform pf;

static const ClaudePlatform *platform(void) {
    if (pf.now_ms) return &pf;
    pf.now_ms = bm_claude_now_ms;
    pf.mono_ns = bm_claude_mono_ns;
    pf.random = bm_claude_random;
    pf.write_out = bm_claude_write_out;
    pf.isatty = bm_claude_isatty;
    pf.term_size = bm_claude_term_size;
    pf.set_raw = bm_claude_set_raw;
    pf.stdin_start = bm_claude_stdin_start;
    pf.stdin_read = bm_claude_stdin_read;
    pf.net_connect = bm_claude_net_connect;
    pf.net_write = bm_claude_net_write;
    pf.net_close = bm_claude_net_close;
    pf.wait = bm_claude_wait;
    pf.poll_interrupt = bm_claude_poll_interrupt;
    pf.digest = bm_claude_digest;
    pf.hmac = bm_claude_hmac;
    pf.aes_ecb = bm_claude_aes_ecb;
    pf.pbkdf2 = bm_claude_pbkdf2;
    pf.zlib = bm_claude_zlib;
    pf.rss = bm_claude_rss;
    /* Claude Code sees Linux (proc.platform defaults to linux in node.js) */
    pf.sysname = "Linux";
    pf.nodename = "berrry";
    pf.release = "6.0.0-berrry-baremetal";
    pf.version = "#1";
    pf.machine = "i686";
    pf.cpus = 1;
    pf.totalmem = bm_claude_totalmem();
    return &pf;
}

static ClaudeHost *current;

/* Run Claude Code to completion on the calling fiber; returns the exit
 * status. */
int bm_claude_run(const char *host_dir, const char *script, const char *cwd, int argc,
                  const char *const *argv, const char *const *envp, int timing) {
    ClaudeHostConfig cfg = {0};
    cfg.platform = platform();
    cfg.host_dir = host_dir;
    cfg.script = script;
    cfg.argc = argc;
    cfg.argv = argv;
    cfg.envp = envp;
    cfg.interactive = 1;
    cfg.report_timing = timing;
    cfg.stack_size = 12u << 20; /* the fiber has 16 MiB (claude_term.zig) */
    cfg.cwd = cwd;
    cfg.free_runtime = 1; /* the kernel lives on after the run */
    current = claude_host_new(&cfg);
    int status = claude_host_run(current);
    claude_host_free(current);
    current = NULL;
    return status;
}

/* Ctrl-C from outside / the terminal closed: stop at the next interrupt. */
void bm_claude_cancel(void) {
    if (current) claude_host_cancel(current);
}
