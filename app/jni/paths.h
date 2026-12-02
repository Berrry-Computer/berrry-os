#ifndef PATHS_H
#define PATHS_H

/* Overridable (-DVIBE_ROOT=...) for the Mac harness of the QuickJS host
 * (scripts/test-android-host.sh); every device build uses the default. */
#ifndef VIBE_ROOT
#define VIBE_ROOT "/sdcard/berry-os/vibe"
#endif

#define APPS_DIR    VIBE_ROOT "/apps/"
#define PLATFORM_DIR VIBE_ROOT "/android/eink/minimal_phone"
/* STATE_DIR is overridable at compile time (-DSTATE_DIR=...) so the offscreen
 * testbed can sandbox state writes away from the live app's state/ dir. */
#ifndef STATE_DIR
#define STATE_DIR   VIBE_ROOT "/state/"
#endif
#define DATA_DIR    VIBE_ROOT "/data/"
#define FONTS_DIR   VIBE_ROOT "/fonts/"
#define BOOT_SPEC_PATH VIBE_ROOT "/boot"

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
