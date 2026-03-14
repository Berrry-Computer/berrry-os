#include "widget.h"
#include "paths.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <android/log.h>

#define TAG "VibeWidget"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

int widget_size_to_height(const char* size) {
    if (!size || !size[0]) return 160;
    if (strcmp(size, "small") == 0) return 80;
    if (strcmp(size, "medium") == 0) return 160;
    if (strcmp(size, "large") == 0) return 320;
    if (strcmp(size, "full") == 0) return 800;
    return 160;
}

/*
 * Parse spec format: {category}.{type}.{variant}@{size}+{feature}+{feature}({param~type,param~type})
 * Only category.type is required.
 */
int widget_parse_spec(const char* spec, WidgetSpec* out) {
    if (!spec || !out) return -1;
    memset(out, 0, sizeof(WidgetSpec));
    strncpy(out->spec, spec, 255);

    char buf[256];
    strncpy(buf, spec, 255);
    buf[255] = '\0';

    /* Extract params section (...) */
    char* paren = strchr(buf, '(');
    if (paren) {
        *paren = '\0';
        char* paren_end = strchr(paren + 1, ')');
        if (paren_end) *paren_end = '\0';

        char* params_str = paren + 1;
        char* tok = strtok(params_str, ",");
        while (tok && out->param_count < 16) {
            char* tilde = strchr(tok, '~');
            if (tilde) {
                *tilde = '\0';
                strncpy(out->params[out->param_count].name, tok, 31);
                strncpy(out->params[out->param_count].type, tilde + 1, 7);
            } else {
                strncpy(out->params[out->param_count].name, tok, 31);
                strcpy(out->params[out->param_count].type, "str");
            }
            out->param_count++;
            tok = strtok(NULL, ",");
        }
    }

    /* Extract features +feat+feat */
    char* plus = strchr(buf, '+');
    if (plus) {
        char* features_str = plus;
        *features_str = '\0';
        features_str++;
        char* ftok = strtok(features_str, "+");
        while (ftok && out->feature_count < 8) {
            strncpy(out->features[out->feature_count], ftok, 31);
            out->feature_count++;
            ftok = strtok(NULL, "+");
        }
    }

    /* Extract size @size */
    char* at = strchr(buf, '@');
    if (at) {
        *at = '\0';
        strncpy(out->size, at + 1, 15);
    } else {
        strcpy(out->size, "medium");
    }

    /* Parse category.type.variant */
    char* dot1 = strchr(buf, '.');
    if (!dot1) {
        strncpy(out->category, buf, 31);
        return -1;
    }

    *dot1 = '\0';
    strncpy(out->category, buf, 31);

    char* dot2 = strchr(dot1 + 1, '.');
    if (dot2) {
        *dot2 = '\0';
        strncpy(out->type, dot1 + 1, 31);
        strncpy(out->variant, dot2 + 1, 31);
    } else {
        strncpy(out->type, dot1 + 1, 31);
    }

    /* filename is the full spec (used to find .js file on disk) */
    strncpy(out->filename, spec, 255);
    out->filename[255] = '\0';

    LOGI("Parsed spec: cat=%s type=%s var=%s size=%s features=%d params=%d",
         out->category, out->type, out->variant, out->size,
         out->feature_count, out->param_count);
    return 0;
}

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
