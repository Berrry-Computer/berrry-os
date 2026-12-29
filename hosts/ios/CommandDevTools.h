// Small in-process developer commands for the iOS terminal and agents:
// checksums, sqlite3, patch, zip/unzip, nc, ping, dig/nslookup/host.
//
// The tools are plain C over a BerrryToolIO (no ios_system, no UIKit), so
// tools/ios/test-devtools-mac.sh builds and runs them on the Mac. The app
// registers each name with ios_system (BerrryRegisterDevToolCommands) and
// hands them the command thread's own stdio and Ctrl-C flag.
#ifndef BERRRY_COMMAND_DEVTOOLS_H
#define BERRRY_COMMAND_DEVTOOLS_H
#include <stdio.h>
#ifdef __cplusplus
extern "C" {
#endif

typedef struct BerrryToolIO {
    FILE *in, *out, *err;
    int interactive;                 // stdin is a human terminal (REPL prompts)
    int (*cancelled)(void *context); // Ctrl-C; may be NULL
    void *context;
} BerrryToolIO;

static inline int berrry_tool_cancelled(const BerrryToolIO *io) {
    return io->cancelled && io->cancelled(io->context);
}

// Each returns the exit status. argv[0] picks the variant where one function
// serves several names.
int berrry_tool_sum(int argc, char **argv, BerrryToolIO *io);     // sha1sum sha224sum sha256sum sha384sum sha512sum md5sum shasum
int berrry_tool_patch(int argc, char **argv, BerrryToolIO *io);   // patch
int berrry_tool_unzip(int argc, char **argv, BerrryToolIO *io);   // unzip
int berrry_tool_zip(int argc, char **argv, BerrryToolIO *io);     // zip
int berrry_tool_sqlite3(int argc, char **argv, BerrryToolIO *io); // sqlite3
int berrry_tool_nc(int argc, char **argv, BerrryToolIO *io);      // nc
int berrry_tool_ping(int argc, char **argv, BerrryToolIO *io);    // ping
int berrry_tool_dig(int argc, char **argv, BerrryToolIO *io);     // dig nslookup host

#ifdef __OBJC__
void BerrryRegisterDevToolCommands(void);
#endif

#ifdef __cplusplus
}
#endif
#endif
