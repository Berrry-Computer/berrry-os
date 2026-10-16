#pragma once
/* Main-thread-only adapter. The engine lives for the application lifetime. */
int berrry_start(const char *resources, const char *documents, int width, int height, double scale);
const unsigned char *berrry_pixels(void);
int berrry_tick(void);
int berrry_touch(int phase, int x, int y); /* 0 down, 1 move, 2 up, 3 cancel */
int berrry_key(const char *key, const char *text);
void berrry_save(void);
const char *berrry_route(void);

int berrry_zone_count(void);
const char *berrry_zone(int index, int *x, int *y, int *w, int *h);
const char *berrry_zone_label(int index);
