#ifndef BERRRY_GETOPT_TLS_H
#define BERRRY_GETOPT_TLS_H
// Force-included into every ios_system command source
// (tools/ios/build-command-frameworks.sh). Commands of different jobs run at
// once on their own threads, so getopt's state is per thread, the same way
// errno is: optind and friends name the calling thread's copy. The system
// headers come first so their `extern int optind;` lines are not rewritten.
#include <unistd.h>
#include <getopt.h>
#ifdef __cplusplus
extern "C" {
#endif
int *berrry_optind(void);
int *berrry_opterr(void);
int *berrry_optopt(void);
int *berrry_optreset(void);
char **berrry_optarg(void);
#ifdef __cplusplus
}
#endif
#define optind (*berrry_optind())
#define opterr (*berrry_opterr())
#define optopt (*berrry_optopt())
#define optreset (*berrry_optreset())
#define optarg (*berrry_optarg())
#endif
