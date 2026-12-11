/* The scene as data, for a host whose own compositor draws the layers (iOS:
 * one CALayer per layer, see hosts/ios/LayerPresenter.m). The model, its clock,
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
    e->base_version++;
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
    /* A swipe over a layer-free page is still a scene (scene() hands it to
     * the presenter as the two moving pages, see swipe_scene). */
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

static int card_items(LayerEngine* e, LayerSceneItem* items, int max, int out,
                      const int* band, float band_dx);

/* Swipe slots: below every layer slot (those are >= 0). */
enum { SWIPE_SLOT_BACKDROP = -1, SWIPE_SLOT_OUTGOING = -2,
       SWIPE_SLOT_INCOMING = LAYER_SCENE_SLOT_BASE };

static void swipe_item(LayerSceneItem* it, const LayerEngine* e, int slot, uint32_t serial,
                       uint32_t version, const uint32_t* pixels, int tex_w, int tex_h,
                       float a, float d, float tx) {
    memset(it, 0, sizeof(*it));
    it->slot = slot;
    it->texture_serial = serial;
    it->texture_version = version;
    it->pixels = pixels;
    it->tex_w = tex_w;
    it->tex_h = tex_h;
    it->a = a;
    it->d = d;
    it->tx = tx;
    it->ty = (float)e->swipe_y;
    it->opacity = 1.0f;
    it->clipped = 1;
    it->clip[0] = 0;
    it->clip[1] = e->swipe_y;
    it->clip[2] = e->fb->w;
    it->clip[3] = e->swipe_y + e->swipe_h;
}

/* A page swipe over a layer-free page, as what a presenter can draw: a white
 * backdrop over the band (the base under it holds the page at rest), the
 * outgoing snapshot and the incoming page, both clipped to the band and only
 * translated by swipe_x. Both textures stay put for the whole swipe (the
 * incoming one is the base's band, new once per JS render), so a presenter
 * uploads each once and every frame after that moves two layers. Cards
 * outside the band (chrome) follow on top. A card inside it rides the
 * incoming page, as cpu_compose_swipe bakes it there, when the snapshot has
 * the outgoing cards too (reveal_composited: the home pager's dot under a
 * nav slide); one crossing the band edge takes the software path. A swipe-linked
 * card (a header label scrubbed by swipeHeader/swipeMove) is chrome: the
 * engine sets its present fields every frame, so it is drawn where it is.
 * Without card-carrying snapshot, a card in the band takes the software path. */
static int swipe_scene(LayerEngine* e, LayerSceneItem* items, int max) {
    /* What the slide uncovers: the screen background (paper on an LCD). A
     * new colour is a new 1x1 texture serial, so the presenter re-reads it. */
    static uint32_t backdrop, backdrop_serial, incoming_serial;
    int w = e->fb->w, h = e->swipe_h;
    if (w <= 0 || h <= 0 ||
        e->swipe_y < 0 || e->swipe_y + h > e->fb->h) return -1;
    int outgoing = e->swipe_transition_active && e->swipe_snapshot_valid &&
                   e->swipe_snapshot_cpu && e->swipe_cpu_w == w && e->swipe_cpu_h == h;
    /* Before a reveal (a band drag the engine started, or a cancel) the
     * page on display slides by itself, and its own cards are on it: they
     * ride it like the incoming page's. */
    int band[3] = { e->swipe_y, e->swipe_y + h, e->swipe_snapshot_cards || !outgoing };
    float x = (float)lrintf(e->swipe_x);
    float incoming_x = outgoing ? x + (float)(e->swipe_direction * w) : x;
    /* Chrome cards (a pager's arrows) sit outside the band, over the pages. */
    int cards = card_items(e, NULL, 0, 0, band, incoming_x);
    if (cards < 0) return -1;
    int n = (outgoing ? 3 : 2) + cards;
    if (!items) return n;
    if (max < n) return -1;
    uint32_t bg = e->background_abgr ? e->background_abgr : 0xffffffffu;
    if (!backdrop_serial || backdrop != bg) {
        backdrop = bg;
        backdrop_serial = layer_texture_serial();
    }
    if (!incoming_serial) incoming_serial = layer_texture_serial();
    int out = 0;
    swipe_item(&items[out++], e, SWIPE_SLOT_BACKDROP, backdrop_serial, 0, &backdrop, 1, 1,
               (float)w, (float)h, 0.0f);
    if (outgoing)
        swipe_item(&items[out++], e, SWIPE_SLOT_OUTGOING, e->swipe_snapshot_serial, 0,
                   e->swipe_snapshot_cpu, w, h, 1.0f, 1.0f, x);
    /* Before the incoming page exists (no reveal yet, or a cancel) the page
     * on display slides by itself, as cpu_compose_swipe draws it. */
    swipe_item(&items[out++], e, SWIPE_SLOT_INCOMING, incoming_serial, e->base_version,
               e->fb->pixels + (size_t)e->swipe_y * w, w, h, 1.0f, 1.0f,
               incoming_x);
    return card_items(e, items, max, out, band, incoming_x);
}

/* A card scrubbed by a swipe link (swipeHeader/swipeMove): fixed chrome. */
static int swipe_linked(const LayerEngine* e, const Layer* l) {
    for (int i = 0; i < e->swipe_link_count; i++) {
        const SwipeLink* link = &e->swipe_links[i];
        if (strcmp(link->owner, l->owner)) continue;
        if (!strcmp(link->to_key, l->key) ||
            (!link->move_one && !strcmp(link->from_key, l->key))) return 1;
    }
    return 0;
}

/* The layers back to front, appended after `out` items already written.
 * band (y0, y1, cards_ride) set: a layer reaching into it can't be drawn by
 * itself over a moving page unless cards_ride, and then only from inside it:
 * it moves by band_dx with the incoming page, clipped to the band (one
 * crossing the edge would split between page and fixed chrome), else -1.
 * Swipe-linked cards are chrome and never ride. */
static int card_items(LayerEngine* e, LayerSceneItem* items, int max, int out,
                      const int* band, float band_dx) {
    int n = layer_order(e);
    for (int i = 0; i < n; i++) {
        int slot = e->order[i];
        const Layer* l = &e->layers[slot];
        float opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY, slot);
        /* No pixels: only an app GL surface, whose contents the host holds. */
        if (!l->content || (!l->content->pixels && !l->content->gl_surface_handle) ||
            l->w <= 0 || l->h <= 0 || opacity <= .001f) continue;
        if (!affine_chain(e, slot)) return -1;
        int inband = 0;
        if (band && !swipe_linked(e, l)) {
            int box[4];
            /* Mostly outside, it is chrome reaching in (a footer pager's
             * touch half, lifted over the page's bottom edge): it stays. */
            if (layer_screen_box(e, slot, box) && box[3] > band[0] && box[1] < band[1] &&
                (box[1] + box[3]) / 2 >= band[0] && (box[1] + box[3]) / 2 < band[1]) {
                if (!band[2] || box[1] < band[0] || box[3] > band[1]) return -1;
                inband = 1;
            }
        }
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
        it->gl_surface = l->content->gl_surface_handle;
        it->layer_w = l->w;
        it->layer_h = l->h;
        it->a = (x1 - x0) / (float)l->w;
        it->b = (y1 - y0) / (float)l->w;
        it->c = (x2 - x0) / (float)l->h;
        it->d = (y2 - y0) / (float)l->h;
        it->tx = x0;
        it->ty = y0;
        it->opacity = opacity > 1.0f ? 1.0f : opacity;
        it->clipped = chain_clip(e, slot, it->clip);
        if (inband) {
            int dx = (int)band_dx;
            it->tx += band_dx;
            if (it->clipped) {
                it->clip[0] += dx;
                it->clip[2] += dx;
                if (it->clip[1] < band[0]) it->clip[1] = band[0];
                if (it->clip[3] > band[1]) it->clip[3] = band[1];
            } else {
                it->clip[0] = 0; it->clip[1] = band[0];
                it->clip[2] = e->fb->w; it->clip[3] = band[1];
                it->clipped = 1;
            }
            if (it->clip[0] < 0) it->clip[0] = 0;
            if (it->clip[2] > e->fb->w) it->clip[2] = e->fb->w;
            if (it->clip[2] < it->clip[0]) it->clip[2] = it->clip[0];
            if (it->clip[3] < it->clip[1]) it->clip[3] = it->clip[1];
        }
    }
    return out;
}

int layer_engine_scene(LayerEngine* e, LayerSceneItem* items, int max) {
    if (!e || !e->fb) return 0;
    /* A page transition shifts the base's own pixels, which no layer holds. */
    if (layer_swipe_visible(e)) {
        int n = swipe_scene(e, items, max);
        static int trace = -1;
        if (trace < 0) trace = getenv("BERRRY_TRACE_FRAMES") != NULL;
        if (trace && (items || n < 0))
            printf("swipe_scene n=%d x=%.0f active=%d pending=%d cards=%d drag=%d\n", n,
                   e->swipe_x, e->swipe_transition_active, e->swipe_commit_pending,
                   e->swipe_snapshot_cards, e->swipe_dragging);
        return n;
    }
    int out = card_items(e, items, max, 0, NULL, 0);
    /* NULL items: the count to size the array for (as swipe_scene does). */
    return items && out > max ? max : out;
}
