#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/statvfs.h>
#include <sys/utsname.h>
#include <time.h>
#include <unistd.h>

static void print_file_head(const char *path, int max_lines) {
    FILE *fp = fopen(path, "r");
    if (!fp) {
        printf("%s: %s\n", path, strerror(errno));
        return;
    }

    char line[512];
    int lines = 0;
    while (lines < max_lines && fgets(line, sizeof(line), fp)) {
        if (strncmp(line, "Serial", 6) == 0) {
            printf("Serial: <redacted>\n");
        } else {
            fputs(line, stdout);
        }
        lines++;
    }

    fclose(fp);
}

static void print_statvfs(const char *path) {
    struct statvfs st;
    if (statvfs(path, &st) != 0) {
        printf("%s: statvfs failed: %s\n", path, strerror(errno));
        return;
    }

    unsigned long long block_size = st.f_frsize ? st.f_frsize : st.f_bsize;
    unsigned long long total = (unsigned long long)st.f_blocks * block_size;
    unsigned long long avail = (unsigned long long)st.f_bavail * block_size;
    printf("%s: total=%llu avail=%llu bsize=%lu frsize=%lu flags=0x%lx\n",
           path, total, avail, st.f_bsize, st.f_frsize, st.f_flag);
}

int main(int argc, char **argv) {
    time_t now = time(NULL);
    struct utsname uts;

    puts("hello from berrry native arm linux");
    printf("time_t=%lld\n", (long long)now);
    printf("argc=%d argv0=%s\n", argc, argc > 0 ? argv[0] : "");
    printf("uid=%ld gid=%ld euid=%ld egid=%ld\n",
           (long)getuid(), (long)getgid(), (long)geteuid(), (long)getegid());
    printf("pid=%ld ppid=%ld\n", (long)getpid(), (long)getppid());
    printf("sizeof(void*)=%zu sizeof(long)=%zu\n", sizeof(void *), sizeof(long));

#if defined(__arm__)
    puts("macro: __arm__=1");
#endif
#if defined(__ARM_ARCH)
    printf("macro: __ARM_ARCH=%d\n", __ARM_ARCH);
#endif
#if defined(__ARM_EABI__)
    puts("macro: __ARM_EABI__=1");
#endif
#if defined(__SOFTFP__)
    puts("macro: __SOFTFP__=1");
#endif
#if defined(__ARM_PCS_VFP)
    puts("macro: __ARM_PCS_VFP=1");
#endif

    if (uname(&uts) == 0) {
        printf("uname.sysname=%s\n", uts.sysname);
        printf("uname.release=%s\n", uts.release);
        printf("uname.version=%s\n", uts.version);
        printf("uname.machine=%s\n", uts.machine);
    } else {
        printf("uname failed: %s\n", strerror(errno));
    }

    puts("");
    puts("== statvfs ==");
    print_statvfs("/");
    print_statvfs("/tmp");
    print_statvfs("/mnt/us");

    puts("");
    puts("== /proc/cpuinfo head ==");
    print_file_head("/proc/cpuinfo", 24);

    puts("");
    puts("== /proc/mounts head ==");
    print_file_head("/proc/mounts", 20);

    return 0;
}
