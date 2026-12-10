/* claude-qjs: the bare-metal Claude host on a POSIX machine (Mac harness).
 *
 *   claude-qjs --host-dir DIR --cli cli.chunks|cli.qbc [--timing] [--] args...
 *   claude-qjs --compile cli.chunks cli.qbc [--strip 0|1|2] [--rom]
 *       --rom: atoms by index (needs quickjs-zzz-rom-atoms.patch); run with
 *       CLAUDE_QBC_MMAP=1 to use the bytecode in place from a mapped file
 *   claude-qjs --compile-module mod.cjs NAME mod.cjs.qbc [--strip 0|1|2]
 *       NAME: the path the host loads it under (/claude/host/just-bash/jb.cjs)
 *   claude-qjs --host-dir DIR --node script.js [args...]
 *       a plain node script on the same runtime (no bun shim, no cli)
 *
 * tools/baremetal/claude/build-mac.sh builds it; tools/baremetal/claude/
 * stage-host.sh stages DIR. docs/baremetal-claude.md.
 */
#include "claude_host.h"
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

const ClaudePlatform *claude_platform_posix(void);
extern char **environ;

static ClaudeHostConfig cfg;
static int status;

static void on_usr1(int sig) { (void)sig; claude_host_memstats_request = 1; }

static void *run(void *arg) {
    (void)arg;
    ClaudeHost *h = claude_host_new(&cfg);
    status = claude_host_run(h);
    claude_host_free(h);
    return NULL;
}

int main(int argc, char **argv) {
    const char *host_dir = getenv("CLAUDE_HOST_DIR"), *cli = getenv("CLAUDE_CLI_JS");
    const char **args = calloc(argc + 2, sizeof(char *));
    int n = 0, rest = 0, timing = 0, strip = 2, node = 0;
    args[n++] = "claude";
    for (int i = 1; i < argc; i++) {
        const char *a = argv[i];
        if (rest) { args[n++] = a; continue; }
        if (!strcmp(a, "--compile") && i + 2 < argc) {
            int rom = 0;
            for (int j = i + 3; j < argc; j++) {
                if (!strcmp(argv[j], "--strip") && j + 1 < argc) strip = atoi(argv[j + 1]);
                if (!strcmp(argv[j], "--rom")) rom = 1;
            }
            return claude_host_compile_bundle_rom(argv[i + 1], argv[i + 2], strip, 1, rom);
        }
        if (!strcmp(a, "--compile-module") && i + 3 < argc) {
            int st = 1;
            for (int j = i + 4; j + 1 < argc; j++) if (!strcmp(argv[j], "--strip")) st = atoi(argv[j + 1]);
            return claude_host_compile_module(argv[i + 1], argv[i + 2], argv[i + 3], st);
        }
        if (!strcmp(a, "--host-dir") && i + 1 < argc) host_dir = argv[++i];
        else if (!strcmp(a, "--cli") && i + 1 < argc) cli = argv[++i];
        else if (!strcmp(a, "--node") && i + 1 < argc) { node = 1; cli = argv[++i]; args[0] = cli; rest = 1; }
        else if (!strcmp(a, "--timing")) timing = 1;
        else if (!strcmp(a, "--")) rest = 1;
        else { rest = 1; args[n++] = a; }
    }
    if (!host_dir || !cli) {
        fprintf(stderr, "usage: claude-qjs --host-dir DIR --cli cli.chunks|cli.qbc [--timing] -- args\n"
                        "       claude-qjs --compile cli.chunks cli.qbc [--strip 0|1|2] [--rom]\n"
                        "       claude-qjs --compile-module mod.cjs NAME mod.cjs.qbc [--strip 0|1|2]\n");
        return 2;
    }
    /* CLAUDE_QJS_MEMSTATS: kill -USR1 <pid> takes a heap snapshot */
    if (getenv("CLAUDE_QJS_MEMSTATS")) {
        struct sigaction sa;
        memset(&sa, 0, sizeof sa);
        sa.sa_handler = on_usr1;
        sigaction(SIGUSR1, &sa, NULL);
    }
    cfg.platform = claude_platform_posix();
    cfg.host_dir = host_dir;
    cfg.script = cli;
    cfg.argc = n;
    cfg.argv = args;
    cfg.envp = (const char *const *)environ;
    cfg.interactive = isatty(0) && isatty(1);
    cfg.report_timing = timing;
    cfg.node_mode = node;
    cfg.stack_size = 48u << 20;
    /* QuickJS recursion while compiling 20+ MB scripts: a big thread stack */
    pthread_attr_t at;
    pthread_attr_init(&at);
    pthread_attr_setstacksize(&at, 64u << 20);
    pthread_t t;
    pthread_create(&t, &at, run, NULL);
    {   /* SIGUSR1 goes to the JS thread, so it breaks its poll() at once */
        sigset_t m;
        sigemptyset(&m);
        sigaddset(&m, SIGUSR1);
        pthread_sigmask(SIG_BLOCK, &m, NULL);
    }
    pthread_join(t, NULL);
    fflush(stdout);
    _exit(status);
}
