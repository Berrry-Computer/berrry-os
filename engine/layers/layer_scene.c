/* The scene as data, for a host whose own compositor draws the layers (iOS:
 * one CALayer per layer, see app/ios/LayerPresenter.m). The model, its clock,
 * liveness, hit testing and damage are exactly the software path's; only the
 * final blend moves out of layer_cpu.c. Portable C, no host headers. */
#include "layer_internal.h"

int layer_engine_capture(LayerEngine* e, int64_t now_ms) {
    if (!e || (!e->count && !layer_swipe_visible(e)) || !ensure_base(e)) return 0;
    /* The framebuffer holds the layer-free JS frame. Keep it as the base so a
     * frame the presenter cannot express (a page swipe) can still be blended
     * in software without another JS render. */
    memcpy(e->base, e->fb->pixels, (size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
    e->base_valid = 1;
    if (e->swipe_commit_pending) {
        e->swipe_commit_pending = 0;
        e->swipe_transition_active = 1;
    }
    advance_swipe(e, now_ms);
    layer_advance_model(e, now_ms);
    layer_damage_full(e);
    collect_damage(e);
    int rect[4];
    take_damage(e, rect);
    /* A swipe over a layer-free page is still a scene (scene() reports it as
     * one the presenter cannot draw, so the host composes it in software). */
    return e->count ? e->count : 1;
}

int layer_engine_advance(LayerEngine* e, int64_t now_ms) {
    if (!e || !e->base_valid) return 0;
    advance_swipe(e, now_ms);
    layer_advance_model(e, now_ms);
    collect_damage(e);
    int rect[4];
    return take_damage(e, rect);
}

void layer_engine_damage_all(LayerEngine* e) {
    if (e) e->damage_full = 1;
}

static int affine_chain(const LayerEngine* e, int slot) {
    const float* p = e->present_fields;
    for (int s = slot, depth = 0; s >= 0 && depth < 64;
         s = e->layers[s].parent_slot, depth++) {
        if (fabsf(SOA(p, LAYER_FIELD_MAT_3, s)) > 1e-6f ||
            fabsf(SOA(p, LAYER_FIELD_MAT_7, s)) > 1e-6f ||
            fabsf(SOA(p, LAYER_FIELD_MAT_15, s) - 1.0f) > 1e-6f) return 0;
    }
    return 1;
}

/* Screen-space bounding box of every clip on the layer's ancestor chain
 * (itself included), intersected. Exact for translate/scale; a rotated clip
 * is approximated by its bounding box. */
static int chain_clip(const LayerEngine* e, int slot, int out[4]) {
    int any = 0;
    float x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    for (int s = slot, depth = 0; s >= 0 && depth < 64;
         s = e->layers[s].parent_slot, depth++) {
        const Layer* l = &e->layers[s];
        if (!l->clip_enabled) continue;
        float qx[4], qy[4];
        project_layer_point(e, s, l->clip_x, l->clip_y, &qx[0], &qy[0]);
        project_layer_point(e, s, l->clip_x + l->clip_w, l->clip_y, &qx[1], &qy[1]);
        project_layer_point(e, s, l->clip_x, l->clip_y + l->clip_h, &qx[2], &qy[2]);
        project_layer_point(e, s, l->clip_x + l->clip_w, l->clip_y + l->clip_h,
                            &qx[3], &qy[3]);
        float bx0 = qx[0], bx1 = qx[0], by0 = qy[0], by1 = qy[0];
        for (int q = 1; q < 4; q++) {
            if (qx[q] < bx0) bx0 = qx[q];
            if (qx[q] > bx1) bx1 = qx[q];
            if (qy[q] < by0) by0 = qy[q];
            if (qy[q] > by1) by1 = qy[q];
        }
        if (!any) { x0 = bx0; y0 = by0; x1 = bx1; y1 = by1; any = 1; }
        else {
            if (bx0 > x0) x0 = bx0;
            if (by0 > y0) y0 = by0;
            if (bx1 < x1) x1 = bx1;
            if (by1 < y1) y1 = by1;
        }
    }
    if (!any) return 0;
    out[0] = (int)floorf(x0); out[1] = (int)floorf(y0);
    out[2] = (int)ceilf(x1);  out[3] = (int)ceilf(y1);
    if (out[2] < out[0]) out[2] = out[0];
    if (out[3] < out[1]) out[3] = out[1];
    return 1;
}

int layer_engine_scene(LayerEngine* e, LayerSceneItem* items, int max) {
    if (!e || !e->fb) return 0;
    /* A page transition shifts the base's own pixels, which no layer holds. */
    if (layer_swipe_visible(e)) return -1;
    int n = layer_order(e);
    int out = 0;
    for (int i = 0; i < n; i++) {
        int slot = e->order[i];
        const Layer* l = &e->layers[slot];
        float opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY, slot);
        if (!l->content || !l->content->pixels || l->w <= 0 || l->h <= 0 ||
            opacity <= .001f) continue;
        if (!affine_chain(e, slot)) return -1;
        if (!items || out >= max) { out++; continue; }
        float x0, y0, x1, y1, x2, y2;
        project_layer_point(e, slot, 0, 0, &x0, &y0);
        project_layer_point(e, slot, (float)l->w, 0, &x1, &y1);
        project_layer_point(e, slot, 0, (float)l->h, &x2, &y2);
        LayerSceneItem* it = &items[out++];
        memset(it, 0, sizeof(*it));
        it->slot = slot;
        it->texture_serial = l->content->serial;
        it->texture_version = l->content->version;
        it->pixels = l->content->pixels;
        it->tex_w = l->content->w;
        it->tex_h = l->content->h;
        it->a = (x1 - x0) / (float)l->w;
        it->b = (y1 - y0) / (float)l->w;
        it->c = (x2 - x0) / (float)l->h;
        it->d = (y2 - y0) / (float)l->h;
        it->tx = x0;
        it->ty = y0;
        it->opacity = opacity > 1.0f ? 1.0f : opacity;
        it->clipped = chain_clip(e, slot, it->clip);
    }
    return out > max ? max : out;
}
