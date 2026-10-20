LOCAL_PATH := $(call my-dir)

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
LOCAL_SRC_FILES := main.c renderer.c font.c input.c widget.c hotreload.c jsc_bridge.c ../../engine/layers/layer_model.c ../../engine/layers/layer_cpu.c layer_gpu.c net.c terminal.c webview.c jni_bridge.c image.c kvcache.c
LOCAL_LDLIBS := -llog -landroid -ljnigraphics -lEGL -lGLESv3 -lm
LOCAL_SHARED_LIBRARIES := jsc
LOCAL_STATIC_LIBRARIES := android_native_app_glue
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
