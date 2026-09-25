/* Layer-space <-> screen-space transforms. Inline because they run per layer
 * on the GPU path and per pixel in the software compositor, and were inlined
 * when the engine was one file. Include through layer_internal.h only. */
#ifndef LAYER_GEOM_H
#define LAYER_GEOM_H

static inline void project_layer_point_depth(const LayerEngine* e, int slot, float lx, float ly,
                                      float* out_x, float* out_y, int depth) {
    const float* p = e->present_fields;
    float ax = SOA(p, LAYER_FIELD_ANCHOR_X, slot);
    float ay = SOA(p, LAYER_FIELD_ANCHOR_Y, slot);
    float w = SOA(p, LAYER_FIELD_BOUNDS_W, slot);
    float h = SOA(p, LAYER_FIELD_BOUNDS_H, slot);
    float x = lx - ax * w, y = ly - ay * h;
    const float* m = p + (size_t)LAYER_FIELD_MAT_0 * LAYER_MAX_LAYERS + slot;
    #define MF(i) m[(size_t)(i) * LAYER_MAX_LAYERS]
    float qx = MF(0) * x + MF(4) * y + MF(12);
    float qy = MF(1) * x + MF(5) * y + MF(13);
    float qw = MF(3) * x + MF(7) * y + MF(15);
    if (fabsf(qw) < 1e-6f) qw = qw < 0 ? -1e-6f : 1e-6f;
    float px = SOA(p, LAYER_FIELD_POS_X, slot) + qx / qw;
    float py = SOA(p, LAYER_FIELD_POS_Y, slot) + qy / qw;
    #undef MF
    int parent = e->layers[slot].parent_slot;
    if (parent >= 0 && depth < 64)
        project_layer_point_depth(e, parent, px, py, out_x, out_y, depth + 1);
    else { *out_x = px; *out_y = py; }
}

static inline void project_layer_point(const LayerEngine* e, int slot, float lx, float ly,
                                float* out_x, float* out_y) {
    project_layer_point_depth(e, slot, lx, ly, out_x, out_y, 0);
}

static inline int unproject_layer_point_depth(const LayerEngine* e, int slot, float sx, float sy,
                                        float* out_lx, float* out_ly, int depth) {
    int parent = e->layers[slot].parent_slot;
    if (parent >= 0 && depth < 64) {
        float px, py;
        if (!unproject_layer_point_depth(e, parent, sx, sy, &px, &py, depth + 1)) return 0;
        sx = px; sy = py;
    }
    const float* p = e->present_fields;
    const float* m = p + (size_t)LAYER_FIELD_MAT_0 * LAYER_MAX_LAYERS + slot;
    #define MF(i) m[(size_t)(i) * LAYER_MAX_LAYERS]
    float a = MF(0), b = MF(4), c = MF(12);
    float d = MF(1), f = MF(5), g = MF(13);
    float h = MF(3), i = MF(7), j = MF(15);
    float A = f*j-g*i, B = c*i-b*j, C = b*g-c*f;
    float D = g*h-d*j, E = a*j-c*h, F = c*d-a*g;
    float G = d*i-f*h, H = b*h-a*i, I = a*f-b*d;
    float det = a*A+b*D+c*G;
    #undef MF
    if (fabsf(det) < 1e-8f) return 0;
    float x = sx - SOA(p, LAYER_FIELD_POS_X, slot);
    float y = sy - SOA(p, LAYER_FIELD_POS_Y, slot);
    float qx = A*x+B*y+C, qy = D*x+E*y+F, qw = G*x+H*y+I;
    if (fabsf(qw) < 1e-8f) return 0;
    float w = SOA(p, LAYER_FIELD_BOUNDS_W, slot);
    float hh = SOA(p, LAYER_FIELD_BOUNDS_H, slot);
    *out_lx = qx / qw + SOA(p, LAYER_FIELD_ANCHOR_X, slot) * w;
    *out_ly = qy / qw + SOA(p, LAYER_FIELD_ANCHOR_Y, slot) * hh;
    return 1;
}

static inline int unproject_layer_point(const LayerEngine* e, int slot, float sx, float sy,
                                  float* out_lx, float* out_ly) {
    return unproject_layer_point_depth(e, slot, sx, sy, out_lx, out_ly, 0);
}

static inline int point_inside_clips(const LayerEngine* e, int slot, float sx, float sy) {
    for (int p = slot, depth = 0; p >= 0 && depth < 64;
         p = e->layers[p].parent_slot, depth++) {
        const Layer* l = &e->layers[p];
        if (!l->clip_enabled) continue;
        float x, y;
        if (!unproject_layer_point(e, p, sx, sy, &x, &y)) return 0;
        if (x < l->clip_x || y < l->clip_y ||
            x >= l->clip_x + l->clip_w || y >= l->clip_y + l->clip_h) return 0;
    }
    return 1;
}

#endif
