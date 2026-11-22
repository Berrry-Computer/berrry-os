// Virtual paths for everything the iOS terminal runs (shell commands, Codex,
// Claude, Fx, rg, git). iOS moves the app's data container to a new UUID on
// every install, so any absolute path a tool saved went stale; tools see
// a fixed namespace instead:
//
//   /home/berrry        <container>/Library/Application Support/home  (HOME)
//   /Documents, /Library, /tmp, /SystemData   the same names in <container>
//   /opt/berrry/app     the app bundle
//
// Anything else passes through (/dev/null, /usr, /System). A real path from
// an older container or bundle (a stale saved path) maps to the current one.
//
// Each tool image carries its own hidden copy (berrry_vfs_libc.c includes
// this file) and configures itself from the process: the container from the
// user temp dir, the bundle from the executable path. Outside an iOS app
// container (Mac tests, probes) it stays off until berrry_vfs_init is called.
#ifndef BERRRY_VFS_H
#define BERRRY_VFS_H
#include <stddef.h>

#ifndef BERRRY_VFS_API
#define BERRRY_VFS_API
#endif

#ifdef __cplusplus
extern "C" {
#endif

// Sets the mount table. `container` is the data container root (no trailing
// slash), `bundle` the .app directory; either may be NULL. Call once before
// any tool runs: the table is read without locks afterwards. Optional on iOS:
// the first mapping configures from the process (berrry_vfs_auto_init).
BERRRY_VFS_API void berrry_vfs_init(const char *container, const char *bundle);
BERRRY_VFS_API int berrry_vfs_active(void);
// Configures from the process once, if berrry_vfs_init was not called: on in
// an iOS app data container, off elsewhere.
BERRRY_VFS_API void berrry_vfs_auto_init(void);

// Both return `path` itself when nothing changes, `buf` when they rewrote it,
// or NULL (errno ENAMETOOLONG) when the result does not fit. Relative paths
// are returned unchanged.
BERRRY_VFS_API const char *berrry_vfs_to_real(const char *path, char *buf, size_t size);
BERRRY_VFS_API const char *berrry_vfs_to_virtual(const char *path, char *buf, size_t size);

#ifdef __cplusplus
}
#endif
#endif
