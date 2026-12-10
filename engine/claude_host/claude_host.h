/* Claude host on QuickJS: the `__host` native binding surface of
 * hosts/ios/ClaudeHost/ClaudeHost.m, in portable C, so the same JS layer
 * (hosts/ios/ClaudeHost/js/*.js + agents/claude-node/bun-shim.js) runs Claude
 * Code's bundle on any host that can fill a ClaudePlatform.
 *
 * Single-threaded. The host owns one QuickJS runtime and an event queue; the
 * platform delivers stdin, network and terminal events by calling the
 * claude_host_on_* functions (from inside platform->wait, or from any code
 * that runs on the same thread between JS calls). Files go through the C
 * library (open/read/stat/...): POSIX on the Mac, libc.zig on bare metal.
 *
 * Backends: platform_posix.c (macOS/Linux) and the bare-metal kernel
 * (hosts/baremetal/src/claude_platform.zig). docs/baremetal-claude.md.
 */
#ifndef CLAUDE_HOST_H
#define CLAUDE_HOST_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct ClaudeHost ClaudeHost;

/* Network stream events, claude_host_on_net(kind). */
enum { CLAUDE_NET_CONNECTED = 1, CLAUDE_NET_DATA = 2, CLAUDE_NET_END = 3, CLAUDE_NET_ERROR = 4 };

/* Child processes (child_process), claude_host_on_child(kind). */
enum { CLAUDE_CHILD_DATA = 1, CLAUDE_CHILD_EOF = 2, CLAUDE_CHILD_EXIT = 3 };
/* ClaudeSpawn.stdio[i]: one of these, or an fd of this process to give the
 * child as its fd i (dup2; the caller keeps its own). */
enum { CLAUDE_STDIO_PIPE = -1, CLAUDE_STDIO_IGNORE = -2, CLAUDE_STDIO_INHERIT = -3 };
#define CLAUDE_MAX_STDIO 10

typedef struct ClaudeSpawn {
    const char *const *argv;  /* argv[0]: a path, or a name looked up in env PATH */
    const char *const *envp;  /* "K=V", NULL-terminated: the child's whole env */
    const char *cwd;          /* absolute */
    int nstdio;               /* entries used in stdio (>= 3) */
    int stdio[CLAUDE_MAX_STDIO];
    int detached;             /* own session (setsid): process.kill(-pid) reaches its group */
} ClaudeSpawn;

/* spawnSync's result (proc_run). out/err are malloc'd (caller frees). */
typedef struct ClaudeRunResult {
    int pid;
    int status;               /* exit code, -1 when signal is set */
    const char *signal;       /* "SIGTERM" ..., NULL */
    int timed_out, overflow;  /* past timeout_ms / max_buffer: killed with kill_signal */
    uint8_t *out, *err;
    size_t outn, errn;
} ClaudeRunResult;

typedef struct ClaudePlatform {
    /* clocks: wall time in epoch ms, monotonic in ns */
    double (*now_ms)(void);
    double (*mono_ns)(void);
    /* entropy for crypto.randomBytes / getRandomValues; 0 ok, -1 not seeded */
    int (*random)(void *buf, size_t n);

    /* stdio. fd 1 or 2. Returns bytes written or -1. */
    long (*write_out)(int fd, const void *p, size_t n);
    int (*isatty)(int fd);
    void (*term_size)(int *cols, int *rows);
    void (*set_raw)(int raw);
    /* Start delivering stdin through claude_host_on_stdin (n == 0: EOF). */
    void (*stdin_start)(ClaudeHost *h);
    /* Synchronous stdin read (fs.readSync(0)): bytes read, 0 at EOF, -1 when
     * nothing is available now (EAGAIN). After stdin_start on a terminal it
     * must not block: Node's TTY stdin is non-blocking, and Claude Code
     * drains it with readSync on exit until EAGAIN. */
    long (*stdin_read)(void *p, size_t n);

    /* Outbound TCP (optionally TLS) streams, identified by the host's sid.
     * connect is asynchronous: report CONNECTED or ERROR later. */
    int (*net_connect)(ClaudeHost *h, int sid, const char *host, int port, int tls);
    long (*net_write)(int sid, const void *p, size_t n);
    void (*net_close)(int sid);

    /* Wait for events (deliver them with claude_host_on_*), at most
     * timeout_ms (< 0: until something happens). */
    void (*wait)(ClaudeHost *h, double timeout_ms);
    /* Called from QuickJS's interrupt handler (every ~10k JS ops); a
     * cooperative host yields to its other work here. Nonzero: interrupt
     * JS (Ctrl-C hard stop). May be NULL. */
    int (*poll_interrupt)(ClaudeHost *h);

    /* crypto primitives: alg "sha1" "sha256" "sha384" "sha512" "md5".
     * Return the output length, or -1 for an unknown algorithm. */
    int (*digest)(const char *alg, const void *p, size_t n, uint8_t out[64]);
    int (*hmac)(const char *alg, const void *key, size_t klen, const void *p, size_t n, uint8_t out[64]);
    /* AES-ECB over len bytes (multiple of 16); 0 ok. */
    int (*aes_ecb)(int encrypt, const uint8_t *key, size_t klen, const uint8_t *in, uint8_t *out, size_t len);
    int (*pbkdf2)(const char *alg, const void *pass, size_t plen, const void *salt, size_t slen,
                  unsigned iterations, uint8_t *out, size_t outlen);
    /* zlib one-shot, kind as ClaudeHost.m (0 inflate .. 6 unzip, 7/8 brotli).
     * *out is malloc'd. 0 ok, else a zlib error code (negative). */
    int (*zlib)(int kind, const uint8_t *in, size_t n, uint8_t **out, size_t *outn);

    /* os info */
    const char *sysname, *nodename, *release, *version, *machine;
    int cpus;
    double totalmem;
    double (*rss)(void);
    /* peak resident size in bytes (memstats); may be NULL */
    double (*peak_rss)(void);
    /* process CPU time (user + system) in ms (memstats); may be NULL */
    double (*cpu_ms)(void);
    /* Map a file read-only for the life of the process (NULL: no mmap).
     * Used for .qbc files written with --rom (CLAUDE_QBC_MMAP=1). May be NULL. */
    const void *(*map_file)(const char *path, size_t *len);
    /* Memory split for CLAUDE_QJS_MEMSTATS, bytes: *anon = memory that only
     * swap could free (macOS phys_footprint, Linux RssAnon), *file = resident
     * file-backed pages (macOS external, Linux RssFile; a mapped .qbc lands
     * here). Returns 0 on success. May be NULL. */
    int (*mem_split)(double *anon, double *file);

    /* Child processes. NULL proc_spawn: none (spawn is ENOSYS; bash/sh run
     * in-process on just-bash, node.js spawnShell). Children are named by
     * the host's id; errors are native errno values; signals cross as names
     * ("SIGTERM"), so the host needs no <signal.h>.
     * spawn: start it; *pid = its pid. Output on pipes arrives through
     * claude_host_on_child (DATA, then EOF per pipe), the end as EXIT (any
     * order with the EOFs). */
    int (*proc_spawn)(ClaudeHost *h, int id, const ClaudeSpawn *s, int *pid);
    /* Write to the child's pipe `index` (0 = stdin); queued, never blocks.
     * 0 or an errno (EPIPE once it is closed). */
    int (*proc_write)(int id, int index, const void *p, size_t n);
    /* Close our end of pipe `index` (stdin: after what is queued). */
    void (*proc_close)(int id, int index);
    /* Signal the child (not its group). 0 or an errno (EINVAL: unknown name). */
    int (*proc_kill)(int id, const char *sig);
    /* ref 0: the child no longer keeps the event loop alive (unref()). */
    void (*proc_ref)(int id, int ref);
    /* Nonzero while a ref'd child runs or has a pipe open. */
    int (*proc_busy)(void);
    /* Synchronous run (spawnSync): input to stdin if it is a pipe, collect
     * stdout/stderr pipes; timeout_ms (0: none) and max_buffer (0: none) kill
     * it with kill_signal. 0 or an errno (the spawn failed). */
    int (*proc_run)(const ClaudeSpawn *s, const void *in, size_t inlen, double timeout_ms,
                    const char *kill_signal, double max_buffer, ClaudeRunResult *r);
    /* process.kill(pid, sig) for another process (pid < 0: a group). */
    int (*kill)(int pid, const char *sig);
    /* this process's pid (0: unknown; the host then says 4242) */
    int pid;
} ClaudePlatform;

typedef struct ClaudeHostConfig {
    const ClaudePlatform *platform;
    const char *host_dir;     /* staged JS runtime (tools/ios/stage-claude-host.sh) */
    const char *script;       /* cli.js / .chunks / .qbc, or the node script */
    int argc;                 /* argv[0] is "claude" (or "node") */
    const char *const *argv;
    const char *const *envp;  /* "K=V", NULL-terminated */
    int interactive;          /* stdin/stdout are a terminal */
    int report_timing;        /* __host.report lines on stderr */
    int node_mode;            /* plain node script (no bun shim) */
    size_t stack_size;        /* QuickJS max stack (bytes), 0 = default */
    size_t memory_limit;      /* 0 = none */
    const char *cwd;          /* process.cwd(); NULL = getcwd() */
    int free_runtime;         /* free the JS heap in claude_host_free (no
                                 process exit cleans up after a run) */
} ClaudeHostConfig;

ClaudeHost *claude_host_new(const ClaudeHostConfig *cfg);
/* Run to completion (event loop until nothing is pending or exit). */
int claude_host_run(ClaudeHost *h);
void claude_host_free(ClaudeHost *h);
/* Ask the run to stop (Ctrl-C from outside): exit status 130. */
void claude_host_cancel(ClaudeHost *h);

/* Platform -> host event delivery (copies the bytes). */
void claude_host_on_stdin(ClaudeHost *h, const void *p, size_t n);
void claude_host_on_net(ClaudeHost *h, int sid, int kind, const void *p, size_t n, const char *error);
void claude_host_on_resize(ClaudeHost *h);
/* A child's event: DATA on pipe `index` (p, n), EOF on pipe `index`, or
 * EXIT with `status` (exit code) or `signal` (its name; status then -1). */
void claude_host_on_child(ClaudeHost *h, int id, int kind, int index, const void *p, size_t n,
                          int status, const char *signal);
/* Nonzero if events are queued (a platform wait can return at once). */
int claude_host_pending(ClaudeHost *h);

/* Heap report (opt-in, CLAUDE_QJS_MEMSTATS=1 -> stderr, =PATH -> appended
 * to PATH): one JSON line of JS_ComputeMemoryUsage + RSS per snapshot. Taken
 * at "cli.js top level done" and whenever this is set (async-signal-safe:
 * main_posix.c sets it on SIGUSR1); the event loop takes the snapshot. */
extern volatile int claude_host_memstats_request;

/* Precompile a .chunks bundle (tools/baremetal/claude/split-bundle.mjs) to a
 * QuickJS bytecode container (.qbc). strip: 0 keep source, 1 strip source
 * (keep line numbers), 2 strip all debug info. Returns 0 on success. */
int claude_host_compile_bundle(const char *chunks_path, const char *out_path, int strip, int verbose);
/* The same with rom != 0: the atoms are written once, as the writer's atom
 * table (JS_WriteRomAtoms), and the chunks refer to them by index, so a
 * loader can run them in place from a mapped file (docs/baremetal-claude.md,
 * "Bytecode in place"). Needs QuickJS with quickjs-zzz-rom-atoms.patch. */
int claude_host_compile_bundle_rom(const char *chunks_path, const char *out_path, int strip, int verbose, int rom);
/* One CommonJS module as bytecode for compile(src, name) to pick up from
 * <name>.qbc (name: the path the host will load it under). */
int claude_host_compile_module(const char *src_path, const char *name, const char *out_path, int strip);

#ifdef __cplusplus
}
#endif
#endif
