// Helpers from berrry_vfs_libc.c for a tool image's own libc stand-ins.
#ifndef BERRRY_VFS_LIBC_H
#define BERRRY_VFS_LIBC_H
#include <stddef.h>

// `path` mapped to a real path: `path` itself, `buf` (PATH_MAX bytes), or
// NULL with errno set.
const char *berrry_vfs_in(const char *path, char *buf) __attribute__((visibility("hidden")));
// Rewrites a real path in place (a buffer of `size` bytes) to its virtual
// form. 0 on success or no change, -1 (ERANGE) when it does not fit.
int berrry_vfs_out(char *path, size_t size) __attribute__((visibility("hidden")));
#endif
