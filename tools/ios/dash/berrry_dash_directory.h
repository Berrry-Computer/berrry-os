#ifndef BERRRY_DASH_DIRECTORY_H
#define BERRRY_DASH_DIRECTORY_H
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>

extern int ios_fchdir(int fd);

// Update both Darwin's thread-local cwd and ios_system's session directory.
// Using pthread_chdir_np alone would leave nested commands in the old cwd.
static inline int berrry_dash_chdir(const char *path) {
    int fd = open(path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) return -1;
    int result = ios_fchdir(fd);
    int saved_errno = errno;
    close(fd);
    errno = saved_errno;
    return result;
}
#endif
