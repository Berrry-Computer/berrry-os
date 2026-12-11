/* evplay: play a touch timeline into an existing evdev node.
 *
 * touch.mjs's fallback for devices without /system/bin/uinput (Android 8.1,
 * e.g. the Nexus 5X). On a userdebug build the shell uid is in the `input`
 * group, so it can write the real touchscreen's /dev/input/eventN; the kernel
 * injects those events like the panel's own. Script on stdin, one per line:
 *     d MS            sleep MS milliseconds
 *     e TYPE CODE VAL write one input_event
 * Built by touch.mjs with the NDK (aarch64, API 27) and pushed to
 * /data/local/tmp. Usage: evplay /dev/input/eventN < script */
#include <fcntl.h>
#include <stdlib.h>
#include <linux/input.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static void sleep_ms(long ms) {
    struct timespec ts = { ms / 1000, (ms % 1000) * 1000000L };
    while (nanosleep(&ts, &ts) != 0) {}
}

int main(int argc, char **argv) {
    if (argc != 2) { fprintf(stderr, "usage: evplay /dev/input/eventN < script\n"); return 2; }
    int fd = open(argv[1], O_WRONLY);
    if (fd < 0) { perror(argv[1]); return 1; }
    /* EVPLAY_TRACE=1: print the CLOCK_MONOTONIC ns of every frame written
     * ("T ns"), the clock SurfaceFlinger's --latency and logcat -v monotonic
     * use, so frames can be lined up against the finger. */
    int trace = getenv("EVPLAY_TRACE") != NULL;
    char line[128];
    struct input_event batch[64];
    int n = 0;
    while (fgets(line, sizeof line, stdin)) {
        long a, b, c;
        if (line[0] == 'e' && sscanf(line + 1, "%ld %ld %ld", &a, &b, &c) == 3) {
            if (n == 64) { write(fd, batch, sizeof batch); n = 0; }
            memset(&batch[n], 0, sizeof batch[n]);
            batch[n].type = (unsigned short)a;
            batch[n].code = (unsigned short)b;
            batch[n].value = (int)c;
            n++;
            /* One write per SYN frame, so a frame never straddles a sleep. */
            if (a == EV_SYN) {
                if (write(fd, batch, sizeof(batch[0]) * n) < 0) { perror("write"); return 1; }
                if (trace) {
                    struct timespec now;
                    clock_gettime(CLOCK_MONOTONIC, &now);
                    printf("T %lld\n", (long long)now.tv_sec * 1000000000LL + now.tv_nsec);
                }
                n = 0;
            }
        } else if (line[0] == 'd' && sscanf(line + 1, "%ld", &a) == 1) {
            sleep_ms(a);
        }
    }
    if (n) write(fd, batch, sizeof(batch[0]) * n);
    close(fd);
    return 0;
}
