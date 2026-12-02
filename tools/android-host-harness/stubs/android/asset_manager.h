/* Mac stand-in for the NDK's android/asset_manager.h: what
 * hosts/android/jni/host_android_boot.c reads the shipped payload with. The harness
 * has no APK, so AAssetManager_open always fails and the host falls back to
 * BERRRY_PAYLOAD_TAR (see ../../harness.c). */
#pragma once
#include <stddef.h>
typedef struct AAssetManager AAssetManager;
typedef struct AAsset AAsset;
enum { AASSET_MODE_UNKNOWN = 0, AASSET_MODE_RANDOM = 1, AASSET_MODE_STREAMING = 2, AASSET_MODE_BUFFER = 3 };
AAsset *AAssetManager_open(AAssetManager *mgr, const char *filename, int mode);
int AAsset_read(AAsset *asset, void *buf, size_t count);
void AAsset_close(AAsset *asset);
