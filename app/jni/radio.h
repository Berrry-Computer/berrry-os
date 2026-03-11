#ifndef RADIO_H
#define RADIO_H

#include <android_native_app_glue.h>

void  radio_init(struct android_app* app);
void  radio_play(const char* url);
void  radio_stop(void);
int   radio_is_playing(void);
void  radio_set_volume(float vol);
float radio_get_volume(void);
void  radio_destroy(void);

#endif
