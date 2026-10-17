#ifndef BERRRY_COMMAND_IO_H
#define BERRRY_COMMAND_IO_H
#include <stddef.h>
#include <sys/socket.h>
#ifdef __cplusplus
extern "C" {
#endif
// Stream adapters for the embedded Fx I/O backend. The caller exclusively owns
// reads/writes on fd AND any duplicates sharing its open-file status for the
// duration of each call; fd must be >= 3. Never
// close/reuse it until the call returns. Cancellation callbacks must not block.
// Return a POSIX error number, or 0 with transferred bytes (read 0 means EOF).
// Calls may transfer fewer bytes than requested. No process signal handlers
// are changed. Socket writes use MSG_NOSIGNAL. O_NONBLOCK and, for other
// writes, the descriptor SIGPIPE setting are temporarily enabled and restored.
// Regular-file kernel I/O is cooperative,
// not forcibly interruptible; stream readiness is polled at 25 ms intervals.
// Configured socket receive/send timeouts are preserved and return ETIMEDOUT.
typedef int (*BerrryIOCancelled)(void *context);
int berrry_io_read(int fd, void *buffer, size_t size, size_t *transferred,
                   BerrryIOCancelled cancelled, void *context);
int berrry_io_write(int fd, const void *buffer, size_t size, size_t *transferred,
                    BerrryIOCancelled cancelled, void *context);
// Nonblocking connect with cooperative cancellation and restored flags.
// timeoutSeconds < 0 means no deadline; zero means already expired.
// Caller must close the socket after any error, including cancellation/timeout:
// a pending kernel connection may otherwise continue after this call returns.
int berrry_io_connect(int fd, const struct sockaddr *address, socklen_t length,
                      double timeoutSeconds, BerrryIOCancelled cancelled, void *context);
#ifdef __cplusplus
}
#endif
#endif
