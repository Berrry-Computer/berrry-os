#ifndef LOCATION_H
#define LOCATION_H

#include <android_native_app_glue.h>

typedef struct {
    double lat;
    double lon;
    float accuracy;
    long long timestamp;  /* epoch ms */
    int valid;            /* 0 = no fix yet */
} LocationData;

void location_init(struct android_app* app);
void location_request(void);           /* trigger a fresh location request */
LocationData location_get(void);       /* read last known location */
void location_destroy(void);

#endif
