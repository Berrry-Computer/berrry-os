// Host side of tools/ios/probe-fx-acp.mjs: Node has no FFI, so this loads the
// embedded Fx library and runs `fx acp` on socket streams the driver passes in.
// Attempt i borrows descriptors 3+3i (input), 4+3i (output), 5+3i (errors).
// After each attempt it prints the status (or the descriptor Fx closed) on
// stdout, then closes its ends so the driver sees EOF on errors.
#include <dlfcn.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>
#include "fx-embedded.h"

typedef int (*fx_run_fn)(int, char **, char **, int, int, int);

static fx_run_fn run;
static char *job_env[6];
static int base, status;

static void *invoke(void *unused) {
    (void)unused;
    char *argv[] = { "fx", "acp", NULL };
    status = run(2, argv, job_env, base, base + 1, base + 2);
    return NULL;
}

int main(int argc, char **argv) {
    if (argc != 4) { fprintf(stderr, "usage: %s LIBRARY JOB_HOME ATTEMPTS\n", argv[0]); return 2; }
    void *library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!library) { fprintf(stderr, "%s\n", dlerror()); return 2; }
    run = (fx_run_fn)dlsym(library, "berrry_fx_run");
    if (!run) { fprintf(stderr, "%s\n", dlerror()); return 2; }
    char home[4096];
    snprintf(home, sizeof(home), "HOME=%s", argv[2]);
    job_env[0] = home;
    job_env[1] = "TERM=dumb";
    job_env[2] = "NO_COLOR=1";
    job_env[3] = "VERCEL_OIDC_TOKEN=";
    job_env[4] = "AI_GATEWAY_API_KEY=e2e-placeholder";
    job_env[5] = NULL;
    int attempts = atoi(argv[3]);
    for (int attempt = 0; attempt < attempts; attempt++) {
        base = 3 + 3 * attempt;
        // Fx takes borrowed blocking descriptors.
        for (int fd = base; fd < base + 3; fd++) {
            int flags = fcntl(fd, F_GETFL);
            if (flags < 0 || fcntl(fd, F_SETFL, flags & ~O_NONBLOCK) < 0) { perror("fcntl"); return 3; }
        }
        // A dedicated native thread with a large stack, as the ABI requires.
        pthread_attr_t attr;
        pthread_t thread;
        pthread_attr_init(&attr);
        pthread_attr_setstacksize(&attr, 16 << 20);
        if (pthread_create(&thread, &attr, invoke, NULL) != 0) { perror("pthread_create"); return 3; }
        pthread_join(thread, NULL);
        pthread_attr_destroy(&attr);
        // Fx borrows all descriptors; it must not close any of them.
        int closed = -1;
        struct stat info;
        for (int fd = base; fd < base + 3; fd++) {
            if (fstat(fd, &info) != 0 && closed < 0) closed = fd;
        }
        if (closed >= 0) printf("closed %d\n", closed);
        else printf("%d\n", status);
        fflush(stdout);
        for (int fd = base; fd < base + 3; fd++) close(fd);
    }
    // Keep the library loaded until process termination.
    return 0;
}
