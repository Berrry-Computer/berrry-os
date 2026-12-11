// Host lifecycle probe, not an iOS runtime adapter. No credentials/network needed.
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "fx-embedded.h"

typedef int (*fx_main_fn)(int, char **, char **);
typedef int (*fx_run_fn)(int, char **, char **, int, int, int);

static int contains(FILE *file, const char *expected) {
    char buffer[32768];
    fflush(file);
    rewind(file);
    size_t n = fread(buffer, 1, sizeof(buffer) - 1, file);
    buffer[n] = 0;
    return strstr(buffer, expected) != NULL;
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    void *library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!library) { fprintf(stderr, "%s\n", dlerror()); return 2; }
    fx_main_fn run = (fx_main_fn)dlsym(library, "berrry_fx_main");
    if (!run) { fprintf(stderr, "%s\n", dlerror()); return 2; }
    fx_run_fn run_streams = (fx_run_fn)dlsym(library, "berrry_fx_run");
    if (!run_streams) { fprintf(stderr, "%s\n", dlerror()); return 2; }
    char *environment[] = { "TERM=dumb", "NO_COLOR=1", NULL };
    char *help[] = { "fx", "help", NULL };
    char *version[] = { "fx", "--version", NULL };
    char *invalid[] = { "fx", "--record", NULL };
    char *replay_error[] = { "fx", "replay", NULL };
    char *replay_json[] = { "fx", "replay", "--json", NULL };
    // Every sentinel must be present: a process-wide exit would truncate the log.
    for (int i = 0; i < 3; i++) {
        int status = run(2, help, environment);
        if (status != 0) return 3;
        fprintf(stderr, "help attempt %d returned status %d\n", i, status);
        status = run(2, version, environment);
        if (status != 0) return 4;
        fprintf(stderr, "version attempt %d returned status %d\n", i, status);
        status = run(2, invalid, environment);
        if (status != 2) return 6;
        fprintf(stderr, "invalid attempt %d returned status %d\n", i, status);
    }
    if (run(-1, help, environment) != 2) return 5;
    for (int i = 0; i < 3; i++) {
        FILE *input = tmpfile(), *output = tmpfile(), *error = tmpfile();
        if (!input || !output || !error) return 7;
        int in_fd = fileno(input), out_fd = fileno(output), err_fd = fileno(error);
        if (run_streams(2, help, environment, in_fd, out_fd, err_fd) != 0) return 8;
        if (run_streams(2, version, environment, in_fd, out_fd, err_fd) != 0) return 9;
        if (run_streams(2, invalid, environment, in_fd, out_fd, err_fd) != 2) return 10;
        if (run_streams(2, replay_error, environment, in_fd, out_fd, err_fd) != 2) return 16;
        if (run_streams(3, replay_json, environment, in_fd, out_fd, err_fd) != 2) return 17;
        if (!contains(output, "Learn more") || !contains(output, "0.0.20")) return 11;
        if (contains(output, "unknown flag --record")) return 12;
        if (!contains(error, "fx: unknown flag --record") || contains(error, "Learn more")) return 13;
        if (!contains(output, "MissingTapePath") || !contains(error, "fx replay: missing tape path")) return 18;
        // Host still owns all three descriptors after command completion.
        if (write(in_fd, "i", 1) != 1 || write(out_fd, "o", 1) != 1 || write(err_fd, "e", 1) != 1) return 14;
        if (run_streams(2, help, environment, 0, 1, 2) != 2) return 15;
        fclose(input); fclose(output); fclose(error);
        fprintf(stderr, "isolated streams attempt %d passed\n", i);
    }
    fprintf(stderr, "embedded lifecycle probe passed\n");
    // Keep the library loaded until process termination; unloading a Zig runtime
    // with global state is a separate lifecycle contract not exercised here.
    return 0;
}
