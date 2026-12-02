#include "CommandIO.h"
#include <sys/socket.h>
#include <unistd.h>
#include <fcntl.h>
#include <poll.h>
#include <errno.h>
#include <limits.h>
#include <time.h>
#include <sys/time.h>

static double monotonicTime(void) {
    struct timespec now; clock_gettime(CLOCK_MONOTONIC, &now);
    return (double)now.tv_sec + (double)now.tv_nsec / 1e9;
}
static int awaitReady(int fd, short events, BerrryIOCancelled cancelled, void *context, double deadline) {
    for (;;) {
        if (cancelled && cancelled(context)) return ECANCELED;
        struct pollfd item = {fd, events, 0};
        int timeout = 25;
        if (deadline) {
            double remaining = deadline - monotonicTime();
            if (remaining <= 0) return ETIMEDOUT;
            if (remaining < 0.025) timeout = (int)(remaining * 1000) + 1;
        }
        int result = poll(&item, 1, timeout);
        if (result < 0) { if (errno == EINTR) continue; return errno; }
        if (cancelled && cancelled(context)) return ECANCELED;
        if (item.revents & POLLNVAL) return EBADF;
        if (result && (item.revents & (events | POLLHUP | POLLERR))) return 0;
    }
}

static int transfer(int fd, void *buffer, size_t size, size_t *transferred,
                    BerrryIOCancelled cancelled, void *context, int writing) {
    if (!transferred) return EINVAL;
    *transferred = 0;
    if (fd < 3 || (!buffer && size)) return EINVAL;
    if (!size) return 0;
    if (cancelled && cancelled(context)) return ECANCELED;
    if (size > SSIZE_MAX) size = SSIZE_MAX;
    struct timeval socketTimeout = {0};
    socklen_t timeoutSize = sizeof(socketTimeout);
    double deadline = 0;
    if (getsockopt(fd, SOL_SOCKET, writing ? SO_SNDTIMEO : SO_RCVTIMEO,
                   &socketTimeout, &timeoutSize) == 0 &&
        (socketTimeout.tv_sec > 0 || socketTimeout.tv_usec > 0)) {
        deadline = monotonicTime() + socketTimeout.tv_sec + socketTimeout.tv_usec / 1e6;
    }
    int originalFlags = fcntl(fd, F_GETFL);
    if (originalFlags < 0) return errno;
    int socketType = 0;
    socklen_t socketTypeSize = sizeof(socketType);
    int socketWrite = writing && getsockopt(fd, SOL_SOCKET, SO_TYPE,
                                            &socketType, &socketTypeSize) == 0;
    // F_SETNOSIGPIPE can fail with EINVAL after a socket disconnects. Use
    // per-send protection for sockets, descriptor protection for other streams.
    int protectDescriptor = writing && !socketWrite;
    int originalNoSignal = protectDescriptor ? fcntl(fd, F_GETNOSIGPIPE) : 1;
    if (originalNoSignal < 0) return errno;
    // Darwin does not reliably honor MSG_DONTWAIT for these streams. The
    // caller's exclusive ownership includes duplicates sharing status flags.
    if (fcntl(fd, F_SETFL, originalFlags | O_NONBLOCK) < 0) return errno;
    int error = 0;
    if (protectDescriptor && !originalNoSignal && fcntl(fd, F_SETNOSIGPIPE, 1) < 0) {
        error = errno;
    } else for (;;) {
        error = awaitReady(fd, writing ? POLLOUT : POLLIN, cancelled, context, deadline);
        if (error) break;
        ssize_t count = socketWrite ? send(fd, buffer, size, MSG_NOSIGNAL)
                                   : writing ? write(fd, buffer, size) : read(fd, buffer, size);
        if (count >= 0) { *transferred = (size_t)count; error = 0; break; }
        error = errno;
        if (error != EINTR && error != EAGAIN && error != EWOULDBLOCK) break;
    }
    if (protectDescriptor && !originalNoSignal && fcntl(fd, F_SETNOSIGPIPE, originalNoSignal) < 0 && !error) error = errno;
    if (fcntl(fd, F_SETFL, originalFlags) < 0 && !error) error = errno;
    return error;
}
__attribute__((visibility("default"), used))
int berrry_io_read(int fd, void *buffer, size_t size, size_t *transferred,
                   BerrryIOCancelled cancelled, void *context) {
    return transfer(fd, buffer, size, transferred, cancelled, context, 0);
}
__attribute__((visibility("default"), used))
int berrry_io_write(int fd, const void *buffer, size_t size, size_t *transferred,
                    BerrryIOCancelled cancelled, void *context) {
    return transfer(fd, (void *)buffer, size, transferred, cancelled, context, 1);
}

__attribute__((visibility("default"), used))
int berrry_io_connect(int fd, const struct sockaddr *address, socklen_t length,
                      double timeoutSeconds, BerrryIOCancelled cancelled, void *context) {
    if (fd < 3 || !address || !length) return EINVAL;
    if (cancelled && cancelled(context)) return ECANCELED;
    if (timeoutSeconds == 0) return ETIMEDOUT;
    double deadline = timeoutSeconds > 0 ? monotonicTime() + timeoutSeconds : 0;
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0) return errno;
    if (fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) return errno;
    int error = connect(fd, address, length) == 0 ? 0 : errno;
    if (error == EINPROGRESS || error == EALREADY || error == EINTR) {
        error = awaitReady(fd, POLLOUT, cancelled, context, deadline);
        if (!error) {
            socklen_t size = sizeof(error);
            if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) < 0) error = errno;
        }
    }
    if (!error && cancelled && cancelled(context)) error = ECANCELED;
    if (fcntl(fd, F_SETFL, flags) < 0 && !error) error = errno;
    return error;
}
