#ifndef WIDGET_H
#define WIDGET_H

typedef struct {
    char category[32];
    char type[32];
    char variant[32];
    char size[16];
    char features[8][32];
    int feature_count;
    struct {
        char name[32];
        char type[8];
    } params[16];
    int param_count;
    char filename[256];
    char spec[256];
} WidgetSpec;

int widget_parse_spec(const char* spec, WidgetSpec* out);
int widget_size_to_height(const char* size);
char* widget_load_js(const char* spec);

#endif
