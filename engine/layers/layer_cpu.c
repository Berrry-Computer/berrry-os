/* Software compositor: blends each layer into the FrameBuffer on the calling
 * thread. Used when there is no GPU path, and the only compositor on hosts
 * that have no GLES. */
#include "layer_internal.h"

static void blend(uint32_t* dst, uint32_t src, float opacity) {
    float a = ((src >> 24) & 0xff) / 255.0f * opacity;
    if (a <= 0) return;
    if (a > 1) a = 1;
    float ia = 1.0f - a;
    int sr = src & 0xff, sg = (src >> 8) & 0xff, sb = (src >> 16) & 0xff;
    uint32_t d = *dst;
    int dr = d & 0xff, dg = (d >> 8) & 0xff, db = (d >> 16) & 0xff;
    int r = (int)(sr * a + dr * ia + .5f);
    int g = (int)(sg * a + dg * ia + .5f);
    int b = (int)(sb * a + db * ia + .5f);
    *dst = 0xff000000u | ((uint32_t)b << 16) | ((uint32_t)g << 8) | (uint32_t)r;
}

/* One screen axis of a separable layer: for each screen column (or row) in
 * [from,to), the texel column (row) it samples, or -1 where a clip or the
 * texture edge leaves it empty. Runs exactly the per-pixel path's arithmetic
 * (unproject_layer_point, point_inside_clips) once per column and once per
 * row instead of once per pixel; see layer_separable. */
static void map_axis(const LayerEngine* e, int slot, int vertical, int from, int to,
                     float other, int* out) {
    const Layer* l = &e->layers[slot];
    int size = vertical ? l->h : l->w;
    for (int i = from; i < to; i++) {
        float sx = vertical ? other : i + .5f, sy = vertical ? i + .5f : other;
        int t = -1;
        int ok = 1;
        for (int p = slot, depth = 0; ok && p >= 0 && depth < 64;
             p = e->layers[p].parent_slot, depth++) {
            const Layer* c = &e->layers[p];
            if (!c->clip_enabled) continue;
            float cx, cy;
            if (!unproject_layer_point(e, p, sx, sy, &cx, &cy)) { ok = 0; break; }
            if (vertical) ok = !(cy < c->clip_y || cy >= c->clip_y + c->clip_h);
            else ok = !(cx < c->clip_x || cx >= c->clip_x + c->clip_w);
        }
        float lx, ly;
        if (ok && unproject_layer_point(e, slot, sx, sy, &lx, &ly)) {
            int v = vertical ? (int)ly : (int)lx;
            if (v >= 0 && v < size) t = v;
        }
        out[i - from] = t;
    }
}

/* A layer whose transform chain has no rotation, skew or perspective
 * (MAT_1/4/3/7 zero for it and every ancestor): its unprojected x depends on
 * the screen x alone and y on the screen y alone -- exactly, in float, since
 * the cross terms are multiplications by zero. Translate and scale cards (the
 * whole retained UI) qualify. */
static int layer_separable(const LayerEngine* e, int slot) {
    const float* p = e->present_fields;
    int depth = 0;
    for (int s = slot; s >= 0; s = e->layers[s].parent_slot, depth++) {
        if (depth > 64) return 0;
        if (SOA(p, LAYER_FIELD_MAT_1, s) != 0.f || SOA(p, LAYER_FIELD_MAT_4, s) != 0.f ||
            SOA(p, LAYER_FIELD_MAT_3, s) != 0.f || SOA(p, LAYER_FIELD_MAT_7, s) != 0.f)
            return 0;
    }
    return 1;
}

/* Per texture row, the longest run [lo,hi) of texels with alpha 255 (lo ==
 * hi: none), cached on the texture. Pixels only change through a new buffer
 * or texture_update_rgba (version++); a GL surface's pixels are a temporary
 * read-back (bake_cards), never cached. */
static const int32_t* opaque_runs(Layer* l) {
    LayerTexture* t = l->content;
    if (!t || !t->pixels || t->gl_surface_handle || t->w != l->w || t->h != l->h) return NULL;
    if (t->opaque_runs && t->opaque_runs_pixels == t->pixels &&
        t->opaque_runs_version == t->version && t->opaque_runs_w == t->w &&
        t->opaque_runs_h == t->h)
        return t->opaque_runs;
    int32_t* runs = (int32_t*)realloc(t->opaque_runs, (size_t)t->h * 2 * sizeof(int32_t));
    if (!runs) return NULL;
    t->opaque_runs = runs;
    for (int y = 0; y < t->h; y++) {
        const uint32_t* row = t->pixels + (size_t)y * t->w;
        int best_lo = 0, best_hi = 0;
        for (int x = 0; x < t->w;) {
            if ((row[x] >> 24) != 255) { x++; continue; }
            int s = x;
            while (x < t->w && (row[x] >> 24) == 255) x++;
            if (x - s > best_hi - best_lo) { best_lo = s; best_hi = x; }
        }
        runs[2 * y] = best_lo;
        runs[2 * y + 1] = best_hi;
    }
    t->opaque_runs_pixels = t->pixels;
    t->opaque_runs_version = t->version;
    t->opaque_runs_w = t->w;
    t->opaque_runs_h = t->h;
    return runs;
}

static int ensure_axis_maps(LayerEngine* e) {
    int need = e->fb->w > e->fb->h ? e->fb->w : e->fb->h;
    if (e->axis_cap >= need) return 1;
    int* c = (int*)realloc(e->axis_cols, (size_t)need * sizeof(int));
    if (!c) return 0;
    e->axis_cols = c;
    int* r = (int*)realloc(e->axis_rows, (size_t)need * sizeof(int));
    if (!r) return 0;
    e->axis_rows = r;
    e->axis_cap = need;
    return 1;
}

/* trunc() of a 32.32 fixed-point value, as (int) truncates a float. */
static inline int fx_trunc(int64_t v) {
    return v >= 0 ? (int)(v >> 32) : -(int)((-v) >> 32);
}

/* Blend one pixel exactly as the per-pixel path of composite_layer does. */
static inline void put_texel(uint32_t* dst, uint32_t s, float opacity, int opaque) {
    if (!opaque) { blend(dst, s, opacity); return; }
    uint32_t a = s >> 24;
    if (a == 255) *dst = s;
    else if (a) blend(dst, s, 1.0f);
}

/* A rotated (or skewed) root layer without perspective or clip: the per-pixel
 * path, without its floating point on almost every pixel. Each pixel's texel
 * is the float unproject truncated to int (composite_layer below). That
 * unproject is an affine map evaluated with rounding; here the same map is
 * stepped exactly in 32.32 fixed point, and `m` bounds how far apart the two
 * can be (float rounding of each step, the fixed-point step error, with a
 * factor of 2 to spare). Where every value within m of the estimate truncates
 * to the same texel, that is the texel the float path picks; where the
 * window straddles a texel edge (about 2m of the pixels) or the window holds
 * any visible texel it is not sure of, the pixel runs the float path itself.
 * Software x87 (the bare-metal host under QEMU) pays ~60 float ops per pixel
 * on that path; rotated kelp in app.tidepool was 97% of its frame.
 * Returns 0 when the layer does not qualify (the caller runs the float
 * path for every pixel). */
static int composite_affine(LayerEngine* e, Layer* l, int slot, float opacity,
                            int x0, int y0, int x1, int y1) {
    if (l->parent_slot >= 0 || l->clip_enabled) return 0;
    const float* p = e->present_fields;
    const float* mat = p + (size_t)LAYER_FIELD_MAT_0 * LAYER_MAX_LAYERS + slot;
    #define MF(i) ((double)mat[(size_t)(i) * LAYER_MAX_LAYERS])
    double a = MF(0), b = MF(4), c = MF(12);
    double d = MF(1), f = MF(5), g = MF(13);
    double h = MF(3), i = MF(7), j = MF(15);
    #undef MF
    if (h != 0 || i != 0) return 0;  /* perspective: qw varies per pixel */
    /* Cofactors (layer_geom.h) with h = i = 0: qw is the constant I. */
    double A = f * j, B = -b * j, C = b * g - c * f;
    double D = -d * j, E = a * j, F = c * d - a * g;
    double I = a * f - b * d;
    if (fabs(I) < 1e-4 || fabs(j * I) < 1e-4) return 0;
    double px = SOA(p, LAYER_FIELD_POS_X, slot), py = SOA(p, LAYER_FIELD_POS_Y, slot);
    double axw = (double)(SOA(p, LAYER_FIELD_ANCHOR_X, slot) * SOA(p, LAYER_FIELD_BOUNDS_W, slot));
    double ayh = (double)(SOA(p, LAYER_FIELD_ANCHOR_Y, slot) * SOA(p, LAYER_FIELD_BOUNDS_H, slot));
    double imag = (fabs(a * f) + fabs(b * d)) / fabs(I);
    /* Largest magnitudes over the box (the map is affine: at its corners). */
    double sx_max = 0, sy_max = 0, lx_max = 0, ly_max = 0;
    for (int k = 0; k < 4; k++) {
        double x = ((k & 1) ? x1 - .5 : x0 + .5) - px;
        double y = ((k & 2) ? y1 - .5 : y0 + .5) - py;
        /* C, F and I are differences: their rounding is relative to the
         * terms, not the result. */
        double tx = fabs(A * x) + fabs(B * y) + fabs(b * g) + fabs(c * f);
        double ty = fabs(D * x) + fabs(E * y) + fabs(c * d) + fabs(a * g);
        double lx = fabs((A * x + B * y + C) / I) * imag + fabs(axw);
        double ly = fabs((D * x + E * y + F) / I) * imag + fabs(ayh);
        double ax = fabs(x) + fabs(y) + fabs(px) + fabs(py) + x1 + y1;
        tx += (fabs(A) + fabs(B)) * ax;  /* x = sx - pos, rounded */
        ty += (fabs(D) + fabs(E)) * ax;
        if (tx > sx_max) sx_max = tx;
        if (ty > sy_max) sy_max = ty;
        if (lx > lx_max) lx_max = lx;
        if (ly > ly_max) ly_max = ly;
    }
    if (lx_max > 1e8 || ly_max > 1e8) return 0;
    /* Each of the ~10 roundings of the float path (cofactors, products, sums,
     * the division, the anchor) is at most 2^-24 of a term no larger than
     * these; 32 * 2^-24 covers them twice over. */
    const double u = 32.0 / 16777216.0;
    double n = (double)(x1 - x0) + 2;
    double mx = u * (sx_max / fabs(I) + lx_max) + n / 4294967296.0;
    double my = u * (sy_max / fabs(I) + ly_max) + n / 4294967296.0;
    if (mx > .05 || my > .05) return 0;
    const double ONE = 4294967296.0;
    int64_t mfx = (int64_t)(mx * ONE) + 1, mfy = (int64_t)(my * ONE) + 1;
    uint32_t mx32 = (uint32_t)mfx, my32 = (uint32_t)mfy;
    uint32_t spanx = 0xffffffffu - 2 * mx32, spany = 0xffffffffu - 2 * my32;
    int64_t stepx =(int64_t)floor(A / I * ONE + .5), stepy = (int64_t)floor(D / I * ONE + .5);
    const uint32_t* tex = l->content->pixels;
    int tw = l->w, th = l->h;
    uint32_t* fbp = e->fb->pixels;
    int fbw = e->fb->w;
    int opaque = opacity == 1.0f;
    for (int y = y0; y < y1; y++) {
        double yy = y + .5 - py, xx = x0 + .5 - px;
        int64_t ex = (int64_t)floor(((A * xx + B * yy + C) / I + axw) * ONE + .5);
        int64_t ey = (int64_t)floor(((D * xx + E * yy + F) / I + ayh) * ONE + .5);
        uint32_t* row = fbp + (size_t)y * fbw;
        for (int x = x0; x < x1; x++, ex += stepx, ey += stepy) {
            /* Common case, 32-bit only: the window sits inside one texel
             * cell on both axes (its fraction is at least m from an edge),
             * so floor = the float path's trunc for cells >= 0. */
            if ((uint32_t)((uint32_t)ex - mx32) <= spanx &&
                (uint32_t)((uint32_t)ey - my32) <= spany) {
                int fx = (int)(ex >> 32), fy = (int)(ey >> 32);
                if (fx >= 0 && fx < tw && fy >= 0 && fy < th) {
                    put_texel(&row[x], tex[(size_t)fy * tw + fx], opacity, opaque);
                    continue;
                }
                if (fx < -1 || fx >= tw || fy < -1 || fy >= th) continue;
            }
            int ux0 = fx_trunc(ex - mfx), ux1 = fx_trunc(ex + mfx);
            if (ux1 < 0 || ux0 >= tw) continue;
            int uy0 = fx_trunc(ey - mfy), uy1 = fx_trunc(ey + mfy);
            if (uy1 < 0 || uy0 >= th) continue;
            if (ux0 == ux1 && uy0 == uy1) {
                put_texel(&row[x], tex[(size_t)uy0 * tw + ux0], opacity, opaque);
                continue;
            }
            /* Unsure: the window holds two texels, or a texel and the edge.
             * Transparent candidates draw nothing whichever one it is. */
            int cx0 = ux0 < 0 ? 0 : ux0, cx1 = ux1 >= tw ? tw - 1 : ux1;
            int cy0 = uy0 < 0 ? 0 : uy0, cy1 = uy1 >= th ? th - 1 : uy1;
            int visible = 0;
            for (int ty = cy0; ty <= cy1 && !visible; ty++)
                for (int tx = cx0; tx <= cx1; tx++)
                    if (tex[(size_t)ty * tw + tx] >> 24) { visible = 1; break; }
            if (!visible) continue;
            float lx, ly;
            if (!unproject_layer_point(e, slot, x + .5f, y + .5f, &lx, &ly)) continue;
            int sx = (int)lx, sy = (int)ly;
            if (sx >= 0 && sx < tw && sy >= 0 && sy < th)
                blend(&row[x], tex[sy * tw + sx], opacity);
        }
    }
    return 1;
}

/* Blend one layer into fb, touching only pixels inside `rect` (x0,y0,x1,y1). */
static void composite_layer(LayerEngine* e, Layer* l, const int rect[4]) {
    int slot = (int)(l - e->layers);
    float opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY, slot);
    if (!l->content || !l->content->pixels || opacity <= .001f) return;
    int box[4];
    if (!layer_screen_box(e, slot, box)) return;
    int x0 = box[0] > rect[0] ? box[0] : rect[0];
    int y0 = box[1] > rect[1] ? box[1] : rect[1];
    int x1 = box[2] < rect[2] ? box[2] : rect[2];
    int y1 = box[3] < rect[3] ? box[3] : rect[3];
    if (x1 <= x0 || y1 <= y0) return;
    const uint32_t* tex = l->content->pixels;
    uint32_t* fbp = e->fb->pixels;
    int fbw = e->fb->w;
    if (!e->cpu_general_only && layer_separable(e, slot) && ensure_axis_maps(e)) {
        /* Same samples as the loop below, a column map and a row map instead
         * of an unproject per pixel. Opaque texels at opacity 1 are a store:
         * blend() returns the source exactly when its alpha is 255. */
        int* cols = e->axis_cols;
        int* rows = e->axis_rows;
        map_axis(e, slot, 0, x0, x1, y0 + .5f, cols);
        map_axis(e, slot, 1, y0, y1, x0 + .5f, rows);
        int cx0 = 0, cx1 = x1 - x0;
        while (cx0 < cx1 && cols[cx0] < 0) cx0++;
        while (cx1 > cx0 && cols[cx1 - 1] < 0) cx1--;
        if (cx0 >= cx1) return;
        int opaque = opacity == 1.0f;
        /* Unscaled columns (texel = first + i): each row's run of opaque
         * texels is a straight copy, the same stores the loop below makes. */
        const int32_t* runs = NULL;
        int c0 = cols[cx0];
        if (opaque && c0 >= 0) {
            int contiguous = 1;
            for (int i = cx0 + 1; i < cx1 && contiguous; i++) contiguous = cols[i] == c0 + (i - cx0);
            if (contiguous) runs = opaque_runs(l);
        }
        for (int y = y0; y < y1; y++) {
            int ty = rows[y - y0];
            if (ty < 0) continue;
            const uint32_t* src = tex + (size_t)ty * l->w;
            uint32_t* dst = fbp + (size_t)y * fbw + x0;
            if (opaque) {
                int i0 = cx0, i1 = cx1;
                if (runs) {
                    /* Screen columns whose texel is in the row's run. */
                    int a = runs[2 * ty] - c0 + cx0, b = runs[2 * ty + 1] - c0 + cx0;
                    if (a < cx0) a = cx0;
                    if (b > cx1) b = cx1;
                    if (a < b) {
                        memcpy(dst + a, src + c0 + (a - cx0), (size_t)(b - a) * sizeof(uint32_t));
                        /* Left of the run here; right of it below. */
                        for (int i = cx0; i < a; i++) {
                            uint32_t s = src[cols[i]];
                            uint32_t al = s >> 24;
                            if (al == 255) dst[i] = s;
                            else if (al) blend(&dst[i], s, 1.0f);
                        }
                        i0 = b;
                    }
                }
                for (int i = i0; i < i1; i++) {
                    int tx = cols[i];
                    if (tx < 0) continue;
                    uint32_t s = src[tx];
                    uint32_t a = s >> 24;
                    if (a == 255) dst[i] = s;
                    else if (a) blend(&dst[i], s, 1.0f);
                }
            } else {
                for (int i = cx0; i < cx1; i++) {
                    int tx = cols[i];
                    if (tx >= 0) blend(&dst[i], src[tx], opacity);
                }
            }
        }
        return;
    }
    if (!e->cpu_general_only && composite_affine(e, l, slot, opacity, x0, y0, x1, y1)) return;
    for (int y = y0; y < y1; y++) for (int x = x0; x < x1; x++) {
        float lx, ly;
        if (!point_inside_clips(e, slot, x + .5f, y + .5f)) continue;
        if (!unproject_layer_point(e, slot, x + .5f, y + .5f, &lx, &ly)) continue;
        int sx = (int)lx, sy = (int)ly;
        if (sx >= 0 && sx < l->w && sy >= 0 && sy < l->h)
            blend(&fbp[y * fbw + x], tex[sy * l->w + sx], opacity);
    }
}

void layer_advance_model(LayerEngine* e, int64_t now_ms) {
    /* A pinched view (layer_engine_view_poll). The hosts stepping the scene
     * here do not enable the tracker today; the unit test does. */
    layer_engine_view_poll(e, now_ms);
    sample_fps(e, now_ms);
    drain_field_patches(e, now_ms);
    advance_field_anims(e, now_ms);
    for (int i = 0; i < e->count; i++) {
        int slot = e->active_slots[i];
        advance_layer(&e->layers[slot], now_ms);
        sync_legacy_fields(e, slot);
    }
    e->dirty = 0;
}

static int cpu_compose_swipe(LayerEngine* e);
static void verify_frame(LayerEngine* e);

/* Keep the composed rect as the last frame (see LayerEngine.front). A full
 * rect makes the copy valid; a partial one only keeps a valid copy current. */
static void save_front(LayerEngine* e, const int rect[4], int was_valid) {
    int w = e->fb->w, h = e->fb->h;
    int full = rect[0] <= 0 && rect[1] <= 0 && rect[2] >= w && rect[3] >= h;
    if (!full && !was_valid) return;
    if (!e->front) {
        e->front = (uint32_t*)malloc((size_t)w * h * sizeof(uint32_t));
        if (!e->front) return;
    }
    for (int y = rect[1]; y < rect[3]; y++)
        memcpy(e->front + (size_t)y * w + rect[0], e->fb->pixels + (size_t)y * w + rect[0],
               (size_t)(rect[2] - rect[0]) * sizeof(uint32_t));
    e->front_valid = 1;
}

enum {
    FB_HOLDS_LAST_FRAME = 0,  /* fb is the last composed frame (C-only frames) */
    FB_HOLDS_BASE = 1,        /* fb is the base everywhere: compose all of it */
    FB_HOLDS_NEW_BASE = 2,    /* fb is the base; outside the damage the last
                                 frame (front) is still right */
};

/* Redraw only what changed: put the base back inside the damage rect and
 * blend the layers that reach into it. Pixels outside the rect are already
 * right, since nothing covering them changed. */
static int compose_damage(LayerEngine* e, int fb_holds) {
    collect_damage(e);
    int rect[4];
    int front_was_valid = e->front_valid;
    int w = e->fb->w, h = e->fb->h;
    if (!take_damage(e, rect)) {
        e->front_valid = front_was_valid;
        if (fb_holds == FB_HOLDS_NEW_BASE) {
            /* Nothing changed: the frame is the last one, cards included. */
            memcpy(e->fb->pixels, e->front, (size_t)w * h * sizeof(uint32_t));
            e->fb->dirty = 1;
            verify_frame(e);
        }
        return 0;
    }
    if (fb_holds == FB_HOLDS_LAST_FRAME && e->base_valid) {
        for (int y = rect[1]; y < rect[3]; y++)
            memcpy(e->fb->pixels + (size_t)y * w + rect[0],
                   e->base + (size_t)y * w + rect[0],
                   (size_t)(rect[2] - rect[0]) * sizeof(uint32_t));
    } else if (fb_holds == FB_HOLDS_NEW_BASE) {
        /* Inside the rect fb already is the base; outside it is the last
         * frame's cards over an unchanged base. */
        size_t row = (size_t)w * sizeof(uint32_t);
        if (rect[1] > 0) memcpy(e->fb->pixels, e->front, row * rect[1]);
        if (rect[3] < h)
            memcpy(e->fb->pixels + (size_t)rect[3] * w, e->front + (size_t)rect[3] * w,
                   row * (size_t)(h - rect[3]));
        if (rect[0] > 0 || rect[2] < w) {
            for (int y = rect[1]; y < rect[3]; y++) {
                size_t o = (size_t)y * w;
                if (rect[0] > 0)
                    memcpy(e->fb->pixels + o, e->front + o, (size_t)rect[0] * sizeof(uint32_t));
                if (rect[2] < w)
                    memcpy(e->fb->pixels + o + rect[2], e->front + o + rect[2],
                           (size_t)(w - rect[2]) * sizeof(uint32_t));
            }
        }
    }
    int n = layer_order(e);
    for (int i = 0; i < n; i++) {
        Layer* l = &e->layers[e->order[i]];
        const int* b = l->damage_box;
        if (b[2] <= rect[0] || b[0] >= rect[2] || b[3] <= rect[1] || b[1] >= rect[3])
            continue;
        composite_layer(e, l, rect);
    }
    cpu_compose_swipe(e);
    save_front(e, rect, front_was_valid);
    e->fb->dirty = 1;
    verify_frame(e);
    return 1;
}

/* Redraw the whole frame from base on the per-pixel path into a scratch
 * buffer and compare it with what the incremental compose left in fb. */
static void verify_frame(LayerEngine* e) {
    if (!e->cpu_verify || !e->base_valid) return;
    int w = e->fb->w, h = e->fb->h;
    size_t bytes = (size_t)w * h * sizeof(uint32_t);
    uint32_t* full = (uint32_t*)malloc(bytes);
    if (!full) return;
    memcpy(full, e->base, bytes);
    uint32_t* real = e->fb->pixels;
    int general = e->cpu_general_only;
    e->fb->pixels = full;
    e->cpu_general_only = 1;
    int rect[4] = { 0, 0, w, h };
    int n = layer_order(e);
    for (int i = 0; i < n; i++) composite_layer(e, &e->layers[e->order[i]], rect);
    cpu_compose_swipe(e);
    e->fb->pixels = real;
    e->cpu_general_only = general;
    e->cpu_verify_frames++;
    if (!memcmp(full, real, bytes)) {
        fprintf(stderr, "layer_verify ok frame=%d\n", e->cpu_verify_frames);
    } else {
        e->cpu_verify_mismatches++;
        int d[4] = {0};
        int differ = 0;
        for (int i = 0; i < w * h; i++) if (full[i] != real[i]) {
            int x = i % w, y = i / w;
            if (!differ++) { d[0] = d[2] = x; d[1] = d[3] = y; }
            if (x < d[0]) d[0] = x;
            if (x > d[2]) d[2] = x;
            if (y > d[3]) d[3] = y;
        }
        fprintf(stderr, "layer_verify mismatch frame=%d pixels=%d box=%d,%d-%d,%d\n",
                e->cpu_verify_frames, differ, d[0], d[1], d[2], d[3]);
    }
    free(full);
}

/* One row of pixels equal? A word at a time: a freestanding libc's memcmp
 * may go a byte at a time (bare metal's does), and this runs over the whole
 * frame on every JS render. */
static int row_equal(const uint32_t* a, const uint32_t* b, int w) {
    int i = 0;
    for (; i + 4 <= w; i += 4)
        if ((a[i] ^ b[i]) | (a[i + 1] ^ b[i + 1]) | (a[i + 2] ^ b[i + 2]) | (a[i + 3] ^ b[i + 3]))
            return 0;
    for (; i < w; i++) if (a[i] != b[i]) return 0;
    return 1;
}

/* The bounding box (x0,y0,x1,y1) of the pixels where a and b differ. */
static int diff_rect(const uint32_t* a, const uint32_t* b, int w, int h, int out[4]) {
    int y0 = 0;
    while (y0 < h && row_equal(a + (size_t)y0 * w, b + (size_t)y0 * w, w)) y0++;
    if (y0 == h) return 0;
    int y1 = h;
    while (y1 > y0 + 1 && row_equal(a + (size_t)(y1 - 1) * w, b + (size_t)(y1 - 1) * w, w)) y1--;
    int x0 = w, x1 = 0;
    for (int y = y0; y < y1; y++) {
        const uint32_t* ra = a + (size_t)y * w;
        const uint32_t* rb = b + (size_t)y * w;
        int i = 0;
        while (i < x0 && ra[i] == rb[i]) i++;
        if (i < x0) x0 = i;
        int j = w;
        while (j > x1 && ra[j - 1] == rb[j - 1]) j--;
        if (j > x1) x1 = j;
    }
    out[0] = x0; out[1] = y0; out[2] = x1; out[3] = y1;
    return 1;
}

static int ensure_cpu_swipe_buffers(LayerEngine* e) {
    if (!e || !e->fb || e->fb->w <= 0 || e->swipe_h <= 0) return 0;
    if (e->swipe_snapshot_cpu && e->swipe_incoming_cpu &&
        e->swipe_cpu_w == e->fb->w && e->swipe_cpu_h == e->swipe_h) return 1;
    size_t pixels = (size_t)e->fb->w * e->swipe_h;
    uint32_t* snapshot = (uint32_t*)malloc(pixels * sizeof(uint32_t));
    uint32_t* incoming = (uint32_t*)malloc(pixels * sizeof(uint32_t));
    if (!snapshot || !incoming) {
        free(snapshot);
        free(incoming);
        return 0;
    }
    free(e->swipe_snapshot_cpu);
    free(e->swipe_incoming_cpu);
    /* The new buffers hold nothing yet: a viewport resized mid-transition must
     * not blit uninitialized memory as the outgoing page. */
    e->swipe_snapshot_valid = 0;
    e->swipe_snapshot_cpu = snapshot;
    e->swipe_incoming_cpu = incoming;
    e->swipe_cpu_w = e->fb->w;
    e->swipe_cpu_h = e->swipe_h;
    return 1;
}

int cpu_capture_swipe_snapshot(LayerEngine* e) {
    if (!ensure_cpu_swipe_buffers(e)) return 0;
    for (int row = 0; row < e->swipe_h; row++) {
        memcpy(e->swipe_snapshot_cpu + (size_t)row * e->fb->w,
               e->fb->pixels + (size_t)(e->swipe_y + row) * e->fb->w,
               (size_t)e->fb->w * sizeof(uint32_t));
    }
    e->swipe_snapshot_valid = 1;
    e->swipe_snapshot_serial = layer_texture_serial();
    return 1;
}

static void cpu_blit_swipe_row(uint32_t* dst, const uint32_t* src, int w, int offset) {
    int dst_x = offset > 0 ? offset : 0;
    int src_x = offset < 0 ? -offset : 0;
    int count = w - dst_x;
    if (w - src_x < count) count = w - src_x;
    if (count > 0) memcpy(dst + dst_x, src + src_x, (size_t)count * sizeof(uint32_t));
}

/* CPU equivalent of the GLES scissored two-scene draw. The live incoming
 * scene has already been composed at rest in fb; preserve that viewport, then
 * replace only it with translated outgoing/incoming rows. Chrome outside the
 * viewport therefore stays fixed in both backends. */
static int cpu_compose_swipe(LayerEngine* e) {
    int visible = e && (e->swipe_dragging || e->swipe_anim.active ||
                        e->swipe_commit_pending || e->swipe_transition_active);
    if (!visible || !ensure_cpu_swipe_buffers(e)) return 0;
    int w = e->fb->w;
    for (int row = 0; row < e->swipe_h; row++) {
        memcpy(e->swipe_incoming_cpu + (size_t)row * w,
               e->fb->pixels + (size_t)(e->swipe_y + row) * w,
               (size_t)w * sizeof(uint32_t));
    }
    int outgoing_x = (int)lrintf(e->swipe_x);
    int incoming_x = outgoing_x + e->swipe_direction * w;
    /* Uncovered strip: the screen background (paper on an LCD), not white. */
    uint32_t bg = e->background_abgr ? e->background_abgr : 0xffffffffu;
    for (int row = 0; row < e->swipe_h; row++) {
        uint32_t* dst = e->fb->pixels + (size_t)(e->swipe_y + row) * w;
        const uint32_t* incoming = e->swipe_incoming_cpu + (size_t)row * w;
        for (int x = 0; x < w; x++) dst[x] = bg;
        if (e->swipe_transition_active && e->swipe_snapshot_valid &&
            e->swipe_snapshot_cpu) {
            const uint32_t* outgoing = e->swipe_snapshot_cpu + (size_t)row * w;
            cpu_blit_swipe_row(dst, outgoing, w, outgoing_x);
            cpu_blit_swipe_row(dst, incoming, w, incoming_x);
        } else {
            cpu_blit_swipe_row(dst, incoming, w, outgoing_x);
        }
    }
    e->fb->dirty = 1;
    return 1;
}

/* A JS render has drawn the layer-free frame into fb. If the software
 * compositor's last frame is at hand, damage only what the render changed
 * (the bounding box of the base's changed pixels) plus what the cards changed,
 * and take everything else from that last frame: a render that repaints a
 * clock or one card no longer re-blends every card on the screen. Without a
 * last frame (first frame, after a host compositor or a GL bake, a resize)
 * the whole frame is composed, as before. */
void layer_engine_capture_and_composite(LayerEngine* e, int64_t now_ms) {
    if (!e) return;
    if ((!e->count && !layer_swipe_visible(e)) || !ensure_base(e)) {
        /* fb is a frame this compositor did not make. */
        e->front_valid = 0;
        return;
    }
    int w = e->fb->w, h = e->fb->h;
    int incremental = e->front && e->front_valid && e->base_valid && e->damage_enabled;
    if (incremental) {
        int d[4];
        if (diff_rect(e->fb->pixels, e->base, w, h, d)) {
            for (int y = d[1]; y < d[3]; y++)
                memcpy(e->base + (size_t)y * w + d[0], e->fb->pixels + (size_t)y * w + d[0],
                       (size_t)(d[2] - d[0]) * sizeof(uint32_t));
            damage_add(e, d);
        }
    } else {
        memcpy(e->base, e->fb->pixels, (size_t)w * h * sizeof(uint32_t));
        e->base_valid = 1;
        layer_damage_full(e);
    }
    if (e->swipe_commit_pending) {
        e->swipe_commit_pending = 0;
        e->swipe_transition_active = 1;
    }
    advance_swipe(e, now_ms);
    layer_advance_model(e, now_ms);
    compose_damage(e, incremental ? FB_HOLDS_NEW_BASE : FB_HOLDS_BASE);
}

int layer_engine_bake_cards(LayerEngine* e, LayerGLRead gl_read) {
    if (!e || !e->fb || !ensure_base(e)) return 0;
    int w = e->fb->w, h = e->fb->h;
    memcpy(e->base, e->fb->pixels, (size_t)w * h * sizeof(uint32_t));
    e->base_valid = 1;
    e->front_valid = 0;
    int rect[4] = { 0, 0, w, h };
    int n = layer_order(e);
    for (int i = 0; i < n; i++) {
        Layer* l = &e->layers[e->order[i]];
        LayerTexture* t = l->content;
        if (!t || t->pixels || !t->gl_surface_handle || !gl_read || l->w <= 0 || l->h <= 0) {
            composite_layer(e, l, rect);
            continue;
        }
        /* The host's last frame stands in as pixels for this one blend. */
        uint32_t* frame = malloc((size_t)l->w * l->h * sizeof(uint32_t));
        if (frame && gl_read(t->gl_surface_handle, t->serial, frame, l->w, l->h)) {
            t->pixels = frame;
            composite_layer(e, l, rect);
            t->pixels = NULL;
        }
        free(frame);
    }
    e->fb->dirty = 1;
    return 1;
}

int layer_engine_animate_and_composite(LayerEngine* e, int64_t now_ms) {
    if (!e || !e->base_valid) return 0;
    advance_swipe(e, now_ms);
    layer_advance_model(e, now_ms);
    return compose_damage(e, FB_HOLDS_LAST_FRAME);
}
