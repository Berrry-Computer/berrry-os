#ifndef LAYER_LOG_H
#define LAYER_LOG_H

#define TAG "VibeLayers"
#ifdef __ANDROID__
#include <android/log.h>
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)
#else
#include <stdio.h>
#define LOGI(...) (fprintf(stderr, "I/" TAG ": " __VA_ARGS__), fputc('\n', stderr))
#define LOGE(...) (fprintf(stderr, "E/" TAG ": " __VA_ARGS__), fputc('\n', stderr))
#endif

#endif
