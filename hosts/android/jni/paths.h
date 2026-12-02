#ifndef PATHS_H
#define PATHS_H

/* Where Berrry's files live on Android (docs/security-modes.md).
 *
 * Two homes, one per mode:
 *   Dev     /sdcard/berry-os              shared storage: USB, adb, any app
 *                                         with storage access can write it
 *   Normal  <private>/berry-os            app-private ext4, only this app
 * Each holds the same layout: the git checkout + $HOME, vibe/android (code),
 * vibe/{state,data,fonts,claude-node,codex,...}. The mode itself lives in
 * <private>/mode (engine/boot.h), never on shared storage.
 *
 * VIBE_ROOT is the Dev root as a compile-time literal: the legacy /sdcard
 * trigger files (claude-query.json, testbed.json, term_dump) are Dev-only and
 * keep using it. Everything else reads the active root at run time through
 * the functions below, after vibe_paths_init().
 *
 * Overridable (-DVIBE_ROOT=... -DVIBE_PRIVATE_DIR=...) for the Mac harness
 * (scripts/test-android-host.sh); every device build uses the defaults. */
#ifndef VIBE_ROOT
#define VIBE_ROOT "/sdcard/berry-os/vibe"
#endif
#ifndef VIBE_PRIVATE_DIR
#define VIBE_PRIVATE_DIR "/data/data/com.vibe.os/files"
#endif
#define VIBE_NORMAL_HOME VIBE_PRIVATE_DIR "/berry-os"

/* Pick the active home: dev != 0 -> dirname(VIBE_ROOT), else VIBE_NORMAL_HOME. */
void vibe_paths_init(int dev);
int vibe_paths_dev(void);
const char *vibe_dev_home(void);     /* dirname(VIBE_ROOT), whatever the mode */
const char *vibe_home(void);         /* $HOME, the git checkout, terminal cwd */
const char *vibe_root(void);         /* <home>/vibe */
const char *vibe_platform_dir(void); /* <home>/os (old checkouts: <root>/android/eink/minimal_phone) */
const char *vibe_state_dir(void);    /* <root>/state/ (trailing slash) */
const char *vibe_data_dir(void);     /* <root>/data/  (trailing slash) */
const char *vibe_fonts_dir(void);    /* <root>/fonts/ (trailing slash) */

#define PLATFORM_DIR   (vibe_platform_dir())
#define STATE_DIR      (vibe_state_dir())
#define DATA_DIR       (vibe_data_dir())
#define FONTS_DIR      (vibe_fonts_dir())

/* App-private storage (no other app can read it): the network bridge token
 * lives here, not on /sdcard. Same path loader.c and pty_android.c use. */
#ifndef APP_PRIVATE_DIR
#define APP_PRIVATE_DIR "/data/data/com.vibe.os/files"
#endif

/* The control protocol's socket (engine/bcp.c, docs/control-protocol.md):
 * abstract, named after the package so a second install (a fork, the
 * loader under another id) does not collide. The Mac harness passes a path. */
#ifndef BCP_SOCKET_NAME
#define BCP_SOCKET_NAME "@berrry.com.vibe.os"
#endif

#endif
