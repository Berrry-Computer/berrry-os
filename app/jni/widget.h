#ifndef WIDGET_H
#define WIDGET_H

/* Load a widget's JS source from APPS_DIR/{spec}.js. Caller frees. */
char* widget_load_js(const char* spec);

#endif
