#ifndef JNI_BRIDGE_H
#define JNI_BRIDGE_H

#include <jni.h>
#include <JavaScriptCore/JavaScript.h>
#include <android_native_app_glue.h>

#define JNI_BRIDGE_MAX_HANDLES 256

void jni_bridge_init(struct android_app* app);
void jni_bridge_destroy(void);

/* Dispatch completed async JNI results. Called from main loop. Returns count. */
int jni_bridge_pump(void);

/* Register env.jni.* functions — called from build_env_object in jsc_bridge.c */
void jni_bridge_register(JSContextRef ctx, JSObjectRef env);

/* ---- Sync C helpers (for jsc_bridge.c wrappers) ---- */

/* Get a JNIEnv for the current thread. Sets *was_attached=1 if newly attached. */
JNIEnv* jni_bridge_get_env(int* was_attached);
void jni_bridge_release_env(int was_attached);
jobject jni_bridge_get_activity(void);

#endif
