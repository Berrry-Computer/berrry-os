LOCAL_PATH := $(call my-dir)

# libvibe.so: the shared engine (engine/*.c, also the Kindle and iOS core) on
# QuickJS, hosted by host_android.c. It exports vibe_get_api and android_main,
# so it runs from the loader APK (as libvibe_real.so) or directly from the
# APK. See docs/architecture.md, "The Android host".

QJS_VERSION := 2026-06-04
QJS_DIR := ../../tools/kindle/artifacts/quickjs-$(QJS_VERSION)

# berrry_text: the vendored text shaping library engine/shape.c calls
# (engine/vendor/, NOTICE.md). HarfBuzz is one C++ unit built without
# exceptions or RTTI; with APP_STL := none it compiles against the NDK's
# libc++ headers but links nothing from libc++ (it needs only libc).
VENDOR := ../../engine/vendor
include $(CLEAR_VARS)
LOCAL_MODULE := berrry_text
LOCAL_CPP_EXTENSION := .cc
LOCAL_SRC_FILES := $(VENDOR)/harfbuzz/src/harfbuzz.cc
LOCAL_C_INCLUDES := $(LOCAL_PATH)/$(VENDOR)/harfbuzz
LOCAL_CFLAGS := -Os -w -fvisibility=hidden -DHAVE_CONFIG_OVERRIDE_H
LOCAL_CPPFLAGS := -std=c++11 -fno-exceptions -fno-rtti -fno-threadsafe-statics \
	-isystem $(SYSROOT_INC)/usr/include/c++/v1
include $(BUILD_STATIC_LIBRARY)

include $(CLEAR_VARS)
LOCAL_MODULE := vibe
LOCAL_C_INCLUDES := $(LOCAL_PATH)/../../engine $(LOCAL_PATH)/../../engine/layers \
	$(LOCAL_PATH)/$(QJS_DIR) $(LOCAL_PATH) \
	$(LOCAL_PATH)/$(VENDOR)/harfbuzz/src
LOCAL_CFLAGS := -std=gnu11 -O2 -fwrapv -D_GNU_SOURCE -DCONFIG_VERSION=\"$(QJS_VERSION)\"
# The engine core, exactly the files the Kindle runner and iOS build...
LOCAL_SRC_FILES := \
	../../engine/util.c ../../engine/modules.c ../../engine/raster.c ../../engine/shape.c \
	../../engine/bidi.c \
	../../engine/canvas.c ../../engine/canvas_ext.c ../../engine/terminal.c ../../engine/input.c \
	../../engine/env.c ../../engine/fs.c ../../engine/widgets.c \
	../../engine/state.c ../../engine/runtime.c ../../engine/layers_env.c \
	../../engine/layers/layer_model.c ../../engine/layers/layer_cpu.c \
	../../engine/layers/layer_scene.c
# ...the QuickJS interpreter...
LOCAL_SRC_FILES += \
	$(QJS_DIR)/quickjs.c $(QJS_DIR)/libregexp.c $(QJS_DIR)/libunicode.c \
	$(QJS_DIR)/cutils.c $(QJS_DIR)/dtoa.c
# ...and the Android host: BerrryHost + loop, keys/IME, env.jni, the GLES
# layer compositor, WebView overlay, http, PTY spawn, inotify, KV cache.
LOCAL_SRC_FILES += \
	host_android.c host_android_keys.c jni_bridge_qjs.c input.c layer_gpu.c \
	webview.c net.c pty_android.c hotreload.c kvcache.c \
	../../engine/layers/gles/layer_app_gl.c
LOCAL_LDLIBS := -llog -landroid -ljnigraphics -lEGL -lGLESv3 -lm
LOCAL_STATIC_LIBRARIES := android_native_app_glue berrry_text
include $(BUILD_SHARED_LIBRARY)

# vibe_loader — owns main loop, hot-reloads libvibe_real.so
# Links android_native_app_glue (provides android_main thread).
# dlopen's the real .so via vibe_get_api().
include $(CLEAR_VARS)
LOCAL_MODULE := vibe_loader
LOCAL_SRC_FILES := loader.c
LOCAL_LDLIBS := -llog -ldl -landroid
LOCAL_STATIC_LIBRARIES := android_native_app_glue
include $(BUILD_SHARED_LIBRARY)

$(call import-module,android/native_app_glue)
