LOCAL_PATH := $(call my-dir)

# ENGINE selects the widget runtime inside libvibe.so (make ndk ENGINE=...):
#   jsc      (default) main.c + jsc_bridge.c on JavaScriptCore
#   quickjs  the shared engine (engine/*.c, also the Kindle and iOS core) on
#            QuickJS, hosted by host_android.c. Same module name, same exports
#            (vibe_get_api, android_main), so the loader and APK steps do not
#            change. See docs/architecture.md, step 6.
ENGINE ?= jsc

ifeq ($(ENGINE),quickjs)

QJS_VERSION := 2026-06-04
QJS_DIR := ../../tools/kindle/artifacts/quickjs-$(QJS_VERSION)

include $(CLEAR_VARS)
LOCAL_MODULE := vibe
LOCAL_C_INCLUDES := $(LOCAL_PATH)/../../engine $(LOCAL_PATH)/../../engine/layers \
	$(LOCAL_PATH)/$(QJS_DIR) $(LOCAL_PATH)
LOCAL_CFLAGS := -std=gnu11 -O2 -fwrapv -D_GNU_SOURCE -DCONFIG_VERSION=\"$(QJS_VERSION)\"
# The engine core, exactly the files the Kindle runner and iOS build...
LOCAL_SRC_FILES := \
	../../engine/util.c ../../engine/modules.c ../../engine/raster.c \
	../../engine/canvas.c ../../engine/terminal.c ../../engine/input.c \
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
	webview.c net.c pty_android.c hotreload.c kvcache.c
LOCAL_LDLIBS := -llog -landroid -ljnigraphics -lEGL -lGLESv3 -lm
LOCAL_STATIC_LIBRARIES := android_native_app_glue
include $(BUILD_SHARED_LIBRARY)

else ifeq ($(ENGINE),jsc)

# libjsc.so (prebuilt)
include $(CLEAR_VARS)
LOCAL_MODULE := jsc
LOCAL_SRC_FILES := $(LOCAL_PATH)/../../third_party/jsc/lib/$(TARGET_ARCH_ABI)/libjsc.so
include $(PREBUILT_SHARED_LIBRARY)

# vibe native activity (hot-reloadable .so)
# Keeps android_native_app_glue for direct build (make install).
# Also exports vibe_get_api() for loader build (make loader-run).
include $(CLEAR_VARS)
LOCAL_MODULE := vibe
# The layer engine's portable half lives in engine/layers/ (shared with the
# QuickJS engine); layer_gpu.c, the GLES compositor, stays here.
LOCAL_C_INCLUDES := $(LOCAL_PATH)/../../third_party/jsc/include $(LOCAL_PATH)/../../engine/layers
LOCAL_SRC_FILES := main.c renderer.c font.c input.c widget.c hotreload.c jsc_bridge.c ../../engine/layers/layer_model.c ../../engine/layers/layer_cpu.c layer_gpu.c net.c terminal.c pty_android.c webview.c jni_bridge.c image.c kvcache.c
LOCAL_LDLIBS := -llog -landroid -ljnigraphics -lEGL -lGLESv3 -lm
LOCAL_SHARED_LIBRARIES := jsc
LOCAL_STATIC_LIBRARIES := android_native_app_glue
include $(BUILD_SHARED_LIBRARY)

else
$(error ENGINE must be jsc or quickjs, got '$(ENGINE)')
endif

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
