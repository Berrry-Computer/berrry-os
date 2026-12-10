/* claude-measure: run one command and report what it cost, for
 * hosts/kindle/claude-qjs-kindle.sh bench (claude-qjs vs node on the PW5).
 *
 *   claude-measure OUT.json PIDFILE -- cmd args...
 *
 * Forks, writes the child's pid to PIDFILE (the bench reads /proc/<pid>/status
 * and sends SIGUSR1 to it while it runs), waits, then writes one JSON line to
 * OUT.json: wall_ms, user_ms, sys_ms, maxrss_kb (= the child's VmHWM), the
 * exit status, and /proc/meminfo MemAvailable before and after. The child
 * keeps the terminal (a TUI run under ssh -tt); SIGINT/SIGQUIT/SIGHUP are
 * ignored here so Ctrl-C reaches only the child. Static armv7 musl, built by
 * build-claude-qjs.sh.
 */
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static long mem_available_kb(void) {
    FILE *f = fopen("/proc/meminfo", "r");
    char l[128];
    long kb = -1;
    if (!f) return -1;
    while (fgets(l, sizeof l, f))
        if (sscanf(l, "MemAvailable: %ld", &kb) == 1) break;
    fclose(f);
    return kb;
}

static double now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

int main(int argc, char **argv) {
    if (argc < 5 || strcmp(argv[3], "--")) {
        fprintf(stderr, "usage: claude-measure OUT.json PIDFILE -- cmd args...\n");
        return 2;
    }
    long avail0 = mem_available_kb();
    double t0 = now_ms();
    pid_t pid = fork();
    if (pid < 0) { perror("fork"); return 1; }
    if (pid == 0) {
        execvp(argv[4], argv + 4);
        perror(argv[4]);
        _exit(127);
    }
    signal(SIGINT, SIG_IGN);
    signal(SIGQUIT, SIG_IGN);
    signal(SIGHUP, SIG_IGN);
    FILE *pf = fopen(argv[2], "w");
    if (pf) { fprintf(pf, "%d\n", (int)pid); fclose(pf); }
    int st = 0;
    struct rusage ru;
    while (wait4(pid, &st, 0, &ru) < 0) ;
    double wall = now_ms() - t0;
#ifdef __APPLE__
    ru.ru_maxrss /= 1024;   /* bytes there, KiB on Linux (the --local driver test) */
#endif
    FILE *o = fopen(argv[1], "w");
    if (!o) o = stderr;
    fprintf(o, "{\"wall_ms\":%.0f,\"user_ms\":%.0f,\"sys_ms\":%.0f,\"maxrss_kb\":%ld,"
               "\"exit\":%d,\"signal\":%d,\"avail0_kb\":%ld,\"avail1_kb\":%ld}\n",
            wall, ru.ru_utime.tv_sec * 1e3 + ru.ru_utime.tv_usec / 1e3,
            ru.ru_stime.tv_sec * 1e3 + ru.ru_stime.tv_usec / 1e3, ru.ru_maxrss,
            WIFEXITED(st) ? WEXITSTATUS(st) : -1, WIFSIGNALED(st) ? WTERMSIG(st) : 0,
            avail0, mem_available_kb());
    if (o != stderr) fclose(o);
    return WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
}
