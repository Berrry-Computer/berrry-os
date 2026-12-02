/* macOS CLI for the JS engine benchmark: jsbench-mac <fixture_dir> <jsc|qjs> <label> [scale] */
#include <stdio.h>
#include <stdlib.h>
#include "jsbench.h"
int main(int argc, char **argv) {
    if (argc < 4) { fprintf(stderr, "usage: %s fixture_dir jsc|qjs label [scale]\n", argv[0]); return 2; }
    static char out[65536];
    int rc = jsbench_run(argv[1], argv[2], argv[3], argc > 4 ? atoi(argv[4]) : 1, out, sizeof out);
    fputs(out, stdout);
    return rc ? 1 : 0;
}
