#ifndef BERRRY_THREAD_DIRECTORY_H
#define BERRRY_THREAD_DIRECTORY_H
// Darwin SPI exported by the iOS SDK. Used only by this sideloaded runtime.
// A pooled thread must call pthread_fchdir_np(-1) before returning to its pool.
extern int pthread_chdir_np(const char *path);
extern int pthread_fchdir_np(int fd);
#endif
