// Mac driver for the iOS developer commands (hosts/ios/CommandDevTools.h):
// `devtools-harness NAME ARGS...` runs the command NAME with real stdio.
// Built and exercised by tools/ios/test-devtools-mac.sh.
#include "../../hosts/ios/CommandDevTools.h"
#include <signal.h>
#include <string.h>
#include <unistd.h>

static volatile sig_atomic_t interrupted;
static void onInt(int sig) { (void)sig; interrupted = 1; }
static int cancelled(void *context) { (void)context; return interrupted; }

int main(int argc, char **argv) {
    if (argc < 2) { fprintf(stderr, "usage: devtools-harness NAME ARGS...\n"); return 2; }
    signal(SIGINT, onInt);
    signal(SIGPIPE, SIG_IGN);
    BerrryToolIO io = {stdin, stdout, stderr, isatty(0), cancelled, NULL};
    const char *n = argv[1];
    int (*tool)(int, char **, BerrryToolIO *) = NULL;
    if (strstr(n, "sum")) tool = berrry_tool_sum;
    else if (!strcmp(n, "patch")) tool = berrry_tool_patch;
    else if (!strcmp(n, "unzip")) tool = berrry_tool_unzip;
    else if (!strcmp(n, "zip")) tool = berrry_tool_zip;
    else if (!strcmp(n, "sqlite3")) tool = berrry_tool_sqlite3;
    else if (!strcmp(n, "nc")) tool = berrry_tool_nc;
    else if (!strcmp(n, "ping")) tool = berrry_tool_ping;
    else if (!strcmp(n, "dig") || !strcmp(n, "nslookup") || !strcmp(n, "host")) tool = berrry_tool_dig;
    if (!tool) { fprintf(stderr, "devtools-harness: unknown command %s\n", n); return 2; }
    int status = tool(argc - 1, argv + 1, &io);
    fflush(stdout);
    return status;
}
