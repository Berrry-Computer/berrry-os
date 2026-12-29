// `ssh` and `scp` on libssh2 (docs/ios-berrry-os.md, "ssh / scp").
//
// Plain C over file descriptors so the same code runs as an in-process iOS
// command (CommandSsh.m: job-local stdio, the job's size and raw mode) and in
// a Mac harness. libssh2 is dlopen'd: the app embeds holzschu's
// libssh2.framework for native curl, so ssh adds no library of its own.
#ifndef BERRRY_SSH_CLIENT_H
#define BERRRY_SSH_CLIENT_H
#include <stddef.h>

typedef struct BerrrySshIO {
    int input, output, error;
    int input_terminal;          // stdin is the human terminal (prompts, PTY)
    int output_terminal;
    const char *home;            // ~ (virtual on iOS; opened through map)
    const char *user;            // $USER, the default login name
    const char *term;            // $TERM for the remote PTY
    const char *lang;            // $LANG, sent with `env` (servers may refuse)
    int wake;                    // readable after a resize, or -1
    void *context;
    // Virtual path -> path to open. NULL = identity.
    const char *(*map)(void *context, const char *path, char *buffer, size_t size);
    int (*cancelled)(void *context);
    void (*size)(void *context, int *columns, int *rows);
    void (*raw)(void *context, int raw);   // terminal line discipline on/off
} BerrrySshIO;

// Loads libssh2 from `path` once. 0 on success, else fills `problem`.
int berrry_ssh_load(const char *path, char *problem, size_t size);
int berrry_ssh_run(int argc, char **argv, const BerrrySshIO *io);
int berrry_scp_run(int argc, char **argv, const BerrrySshIO *io);

#endif
