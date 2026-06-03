LOCAL_PATH := $(call my-dir)
WPE_LIB_PATH := $(LOCAL_PATH)/../../third_party/wpe/lib/$(TARGET_ARCH_ABI)

# libjsc.so (prebuilt)
include $(CLEAR_VARS)
LOCAL_MODULE := jsc
LOCAL_SRC_FILES := $(LOCAL_PATH)/../../third_party/jsc/lib/$(TARGET_ARCH_ABI)/libjsc.so
include $(PREBUILT_SHARED_LIBRARY)

# WPE prebuilt shared libraries (for link-time symbol resolution)
include $(CLEAR_VARS)
LOCAL_MODULE := glib-2.0
LOCAL_SRC_FILES := $(WPE_LIB_PATH)/libglib-2.0.so
include $(PREBUILT_SHARED_LIBRARY)

include $(CLEAR_VARS)
LOCAL_MODULE := gobject-2.0
LOCAL_SRC_FILES := $(WPE_LIB_PATH)/libgobject-2.0.so
include $(PREBUILT_SHARED_LIBRARY)

include $(CLEAR_VARS)
LOCAL_MODULE := gio-2.0
LOCAL_SRC_FILES := $(WPE_LIB_PATH)/libgio-2.0.so
include $(PREBUILT_SHARED_LIBRARY)

include $(CLEAR_VARS)
LOCAL_MODULE := wpe-1.0
LOCAL_SRC_FILES := $(WPE_LIB_PATH)/libwpe-1.0.so
include $(PREBUILT_SHARED_LIBRARY)

include $(CLEAR_VARS)
LOCAL_MODULE := WPEBackend-android
LOCAL_SRC_FILES := $(WPE_LIB_PATH)/libWPEBackend-android.so
include $(PREBUILT_SHARED_LIBRARY)

include $(CLEAR_VARS)
LOCAL_MODULE := WPEWebKit-2.0
LOCAL_SRC_FILES := $(WPE_LIB_PATH)/libWPEWebKit-2.0.so
include $(PREBUILT_SHARED_LIBRARY)

# vibe native activity (hot-reloadable .so)
# Keeps android_native_app_glue for direct build (make install).
# Also exports vibe_get_api() for loader build (make loader-run).
include $(CLEAR_VARS)
LOCAL_MODULE := vibe
LOCAL_C_INCLUDES := $(LOCAL_PATH)/../../third_party/jsc/include \
    $(LOCAL_PATH)/wpe-ref/headers \
    $(LOCAL_PATH)/wpe-ref/headers/wpe-webkit-2.0 \
    $(LOCAL_PATH)/wpe-ref/headers/wpe-webkit-2.0/wpe-platform \
    $(LOCAL_PATH)/wpe-ref/headers/glib-2.0 \
    $(LOCAL_PATH)/wpe-ref/headers/glib-2.0-config \
    $(LOCAL_PATH)/wpe-ref/headers/libsoup-3.0 \
    $(LOCAL_PATH)/wpe-ref/backend-include
LOCAL_SRC_FILES := main.c renderer.c font.c input.c widget.c hotreload.c jsc_bridge.c net.c terminal.c webview_wpe.c jni_bridge.c image.c kvcache.c
LOCAL_LDLIBS := -llog -landroid -ljnigraphics -lm -lnativewindow
LOCAL_SHARED_LIBRARIES := jsc glib-2.0 gobject-2.0 gio-2.0 wpe-1.0 WPEBackend-android WPEWebKit-2.0
LOCAL_STATIC_LIBRARIES := android_native_app_glue
include $(BUILD_SHARED_LIBRARY)

# vibe_subprocess — JNI helper for WPE subprocess Services
include $(CLEAR_VARS)
LOCAL_MODULE := vibe_subprocess
LOCAL_SRC_FILES := vibe_subprocess.c
LOCAL_LDLIBS := -llog -ldl
include $(BUILD_SHARED_LIBRARY)

# vibe_egltrace — LD_PRELOAD hook for EGL calls in WPE subprocesses
include $(CLEAR_VARS)
LOCAL_MODULE := vibe_egltrace
LOCAL_SRC_FILES := egltrace.c
LOCAL_LDLIBS := -llog -ldl -lEGL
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
