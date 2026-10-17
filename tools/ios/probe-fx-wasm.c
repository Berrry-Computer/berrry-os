/* Validate and compile the actual Fx WASM artifact in a non-JIT interpreter.
 * This deliberately does not claim that host imports or agent tools work yet. */
#include <stdio.h>
#include <stdlib.h>
#include "wasm3.h"

int main(int argc, char **argv) {
    if (argc != 2) { fprintf(stderr, "usage: probe-fx-wasm fx-term.wasm\n"); return 2; }
    FILE *file = fopen(argv[1], "rb");
    if (!file) { perror(argv[1]); return 1; }
    fseek(file, 0, SEEK_END);
    long size = ftell(file);
    rewind(file);
    if (size <= 0 || size > 64 * 1024 * 1024) return 1;
    unsigned char *bytes = malloc((size_t)size);
    if (!bytes || fread(bytes, 1, (size_t)size, file) != (size_t)size) return 1;
    fclose(file);
    IM3Environment env = m3_NewEnvironment();
    IM3Runtime runtime = m3_NewRuntime(env, 1024 * 1024, NULL);
    IM3Module module = NULL;
    M3Result error = m3_ParseModule(env, &module, bytes, (uint32_t)size);
    if (!error) error = m3_LoadModule(runtime, module);
    if (!error) error = m3_CompileModule(module);
    if (error) fprintf(stderr, "FAIL: %s\n", error);
    else puts("PASS: real Fx WASM parses and compiles to interpreter operations without JIT");
    m3_FreeRuntime(runtime);
    m3_FreeEnvironment(env);
    free(bytes);
    return error ? 1 : 0;
}
