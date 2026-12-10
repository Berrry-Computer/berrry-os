/* Mac stand-in for the NDK's android_native_app_glue.h: only what
 * hosts/android/jni/host_android.c and its modules touch. See ../harness.c. */
#pragma once
#include <stdint.h>
#include <jni.h>
#include <android/input.h>
#include <android/native_window.h>
#include <android/asset_manager.h>

typedef struct {
    JavaVM *vm;
    JNIEnv *env;
    jobject clazz;
    AAssetManager *assetManager;
} ANativeActivity;

typedef struct AConfiguration AConfiguration;
enum { ACONFIGURATION_DENSITY_DEFAULT = 0, ACONFIGURATION_DENSITY_NONE = 0xffff };
int32_t AConfiguration_getDensity(AConfiguration *config);

enum {
    APP_CMD_INPUT_CHANGED, APP_CMD_INIT_WINDOW, APP_CMD_TERM_WINDOW, APP_CMD_WINDOW_RESIZED,
    APP_CMD_WINDOW_REDRAW_NEEDED, APP_CMD_CONTENT_RECT_CHANGED, APP_CMD_GAINED_FOCUS,
    APP_CMD_LOST_FOCUS, APP_CMD_CONFIG_CHANGED, APP_CMD_LOW_MEMORY, APP_CMD_START,
    APP_CMD_RESUME, APP_CMD_SAVE_STATE, APP_CMD_PAUSE, APP_CMD_STOP, APP_CMD_DESTROY,
};

struct android_app;
struct android_poll_source {
    int32_t id;
    struct android_app *app;
    void (*process)(struct android_app *app, struct android_poll_source *source);
};

struct android_app {
    void *userData;
    void (*onAppCmd)(struct android_app *app, int32_t cmd);
    int32_t (*onInputEvent)(struct android_app *app, AInputEvent *event);
    ANativeActivity *activity;
    AConfiguration *config;
    ANativeWindow *window;
    int destroyRequested;
};

int ALooper_pollOnce(int timeoutMillis, int *outFd, int *outEvents, void **outData);
void ANativeActivity_finish(ANativeActivity *activity);
