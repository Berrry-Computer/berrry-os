LOCAL_PATH := $(call my-dir)

# libjsc.so (prebuilt)
include $(CLEAR_VARS)
LOCAL_MODULE := jsc
LOCAL_SRC_FILES := $(LOCAL_PATH)/../../third_party/jsc/lib/$(TARGET_ARCH_ABI)/libjsc.so
include $(PREBUILT_SHARED_LIBRARY)

# vibe native activity
include $(CLEAR_VARS)
LOCAL_MODULE := vibe
LOCAL_C_INCLUDES := $(LOCAL_PATH)/../../third_party/jsc/include
LOCAL_SRC_FILES := main.c renderer.c font.c input.c widget.c hotreload.c jsc_bridge.c haptics.c net.c terminal.c radio.c intent.c location.c
LOCAL_LDLIBS := -llog -landroid -ljnigraphics -lm
LOCAL_SHARED_LIBRARIES := jsc
LOCAL_STATIC_LIBRARIES := android_native_app_glue
include $(BUILD_SHARED_LIBRARY)

# vibe_loader — thin dlopen proxy for on-device hot .so reload
include $(CLEAR_VARS)
LOCAL_MODULE := vibe_loader
LOCAL_SRC_FILES := loader.c
LOCAL_LDLIBS := -llog -ldl
include $(BUILD_SHARED_LIBRARY)

$(call import-module,android/native_app_glue)
