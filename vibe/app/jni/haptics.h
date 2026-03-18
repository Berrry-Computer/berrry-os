#ifndef HAPTICS_H
#define HAPTICS_H

#include <android_native_app_glue.h>

void haptics_init(struct android_app* app);
void haptics_vibrate(int ms);
void haptics_pattern(const int* pattern, int count);
void haptics_destroy(void);

#endif
