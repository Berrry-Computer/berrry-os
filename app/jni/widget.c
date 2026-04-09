#include "widget.h"
#include "paths.h"
#include <stdio.h>
#include <stdlib.h>
#include <android/log.h>

#define TAG "VibeWidget"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

char* widget_load_js(const char* spec) {
    char path[512];
    snprintf(path, sizeof(path), APPS_DIR "%s.js", spec);

    FILE* f = fopen(path, "r");
    if (!f) {
        LOGE("Failed to open widget JS: %s", path);
        return NULL;
    }

    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);

    char* data = (char*)malloc(size + 1);
    if (!data) {
        fclose(f);
        return NULL;
    }

    fread(data, 1, size, f);
    data[size] = '\0';
    fclose(f);

    LOGI("Loaded widget JS: %s (%ld bytes)", path, size);
    return data;
}
