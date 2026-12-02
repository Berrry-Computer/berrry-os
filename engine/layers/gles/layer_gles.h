/* The GLES 3 headers for the layer engine's GL parts: Android's NDK ships
 * them as <GLES3/gl3.h>, iOS as the OpenGLES framework. Picked by what the
 * toolchain has, not by host name. Only GL hosts compile anything that
 * includes this (Android: hosts/android/jni/layer_gpu.c; iOS: hosts/ios/LayerGL.m). */
#ifndef LAYER_GLES_H
#define LAYER_GLES_H

#ifndef GLES_SILENCE_DEPRECATION
#define GLES_SILENCE_DEPRECATION 1
#endif

#if __has_include(<OpenGLES/ES3/gl.h>)
#include <OpenGLES/ES3/gl.h>
#include <OpenGLES/ES3/glext.h>
#else
#include <GLES3/gl3.h>
#endif

#endif
