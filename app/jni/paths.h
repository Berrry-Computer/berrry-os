#ifndef PATHS_H
#define PATHS_H

#define VIBE_ROOT "/sdcard/berry-os/vibe"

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

#endif
