#ifndef INTENT_H
#define INTENT_H

#include <android_native_app_glue.h>

void intent_init(struct android_app* app);
void intent_open_url(const char* url);
void intent_set_clipboard(const char* text);
char* intent_get_clipboard(void);  /* caller must free() */
void intent_destroy(void);

#endif
