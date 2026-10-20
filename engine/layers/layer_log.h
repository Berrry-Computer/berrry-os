#ifndef LAYER_LOG_H
#define LAYER_LOG_H

/* The layer engine logs through layer_log() (layer_surface.h), which each
 * side implements: logcat on Android, stderr elsewhere. */
#include "layer_surface.h"

#define LOGI(...) layer_log('I', __VA_ARGS__)
#define LOGE(...) layer_log('E', __VA_ARGS__)

#endif
