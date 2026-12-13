#include "layer_internal.h"


/* A slot's field storage is zero on arrival — calloc'd at startup, and wiped
 * again by release_layer_slot — so a fresh layer only has to write the
 * diagonal. That is 4 scattered writes instead of 16 at a 64KB stride, three
 * arrays deep, on every one of a bulk declaration's layers. */
/* snprintf("%s") costs about half a microsecond per call; a bulk declaration
 * does four per card (owner, key, hit, route_owner) and 16K cards turned that
 * into most of the declaration cost. */
static void copy_str(char* dst, size_t size, const char* src) {
    if (!dst || !size) return;
    if (!src) { dst[0] = 0; return; }
    size_t n = strnlen(src, size - 1);
    memcpy(dst, src, n);
    dst[n] = 0;
}

static void set_identity_fields_zeroed(float* fields, int slot) {
    SOA(fields, LAYER_FIELD_MAT_0, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_5, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_10, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_15, slot) = 1.0f;
}

static void set_identity_fields(float* fields, int slot) {
    for (int f = LAYER_FIELD_MAT_0; f <= LAYER_FIELD_MAT_15; f++)
        SOA(fields, f, slot) = 0.0f;
    SOA(fields, LAYER_FIELD_MAT_0, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_5, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_10, slot) = 1.0f;
    SOA(fields, LAYER_FIELD_MAT_15, slot) = 1.0f;
}

void sync_legacy_fields(LayerEngine* e, int slot) {
    Layer* l = &e->layers[slot];
    float* p = e->present_fields;
    float* m = e->model_fields;
    if (!(l->soa_owned_mask & (1u << LAYER_FIELD_POS_X)))
        SOA(p, LAYER_FIELD_POS_X, slot) = SOA(m, LAYER_FIELD_POS_X, slot) = l->present[0];
    if (!(l->soa_owned_mask & (1u << LAYER_FIELD_POS_Y)))
        SOA(p, LAYER_FIELD_POS_Y, slot) = SOA(m, LAYER_FIELD_POS_Y, slot) = l->present[1];
    SOA(p, LAYER_FIELD_BOUNDS_W, slot) = SOA(m, LAYER_FIELD_BOUNDS_W, slot) = l->w;
    SOA(p, LAYER_FIELD_BOUNDS_H, slot) = SOA(m, LAYER_FIELD_BOUNDS_H, slot) = l->h;
    if (!SOA(p, LAYER_FIELD_ANCHOR_X, slot) && !SOA(p, LAYER_FIELD_ANCHOR_Y, slot)) {
        SOA(p, LAYER_FIELD_ANCHOR_X, slot) = SOA(m, LAYER_FIELD_ANCHOR_X, slot) = .5f;
        SOA(p, LAYER_FIELD_ANCHOR_Y, slot) = SOA(m, LAYER_FIELD_ANCHOR_Y, slot) = .5f;
    }
    uint32_t matrix_mask = 0xffffu << LAYER_FIELD_MAT_0;
    if (!(l->soa_owned_mask & matrix_mask)) {
        float a = l->present[3] * (float)M_PI / 180.0f;
        float c = cosf(a) * l->present[2], s = sinf(a) * l->present[2];
        set_identity_fields(p, slot);
        set_identity_fields(m, slot);
        SOA(p, LAYER_FIELD_MAT_0, slot) = SOA(m, LAYER_FIELD_MAT_0, slot) = c;
        SOA(p, LAYER_FIELD_MAT_1, slot) = SOA(m, LAYER_FIELD_MAT_1, slot) = s;
        SOA(p, LAYER_FIELD_MAT_4, slot) = SOA(m, LAYER_FIELD_MAT_4, slot) = -s;
        SOA(p, LAYER_FIELD_MAT_5, slot) = SOA(m, LAYER_FIELD_MAT_5, slot) = c;
    }
    if (!(l->soa_owned_mask & (1u << LAYER_FIELD_OPACITY)))
        SOA(p, LAYER_FIELD_OPACITY, slot) = SOA(m, LAYER_FIELD_OPACITY, slot) = l->present[4];
}



uint32_t layer_texture_serial(void) {
    static uint32_t next;
    if (++next == 0) next = 1;
    return next;
}

static void release_texture(LayerEngine* e, LayerTexture* texture) {
    if (!e || !texture || --texture->refs > 0) return;
    LayerTexture** link = &e->textures;
    while (*link && *link != texture) link = &(*link)->next;
    if (*link == texture) *link = texture->next;
    if (texture->want_upload && e->pending_uploads > 0) e->pending_uploads--;
    if (texture->gpu_texture) {
        /* The GL worker deletes it on its next frame (under the same lock). */
        if (e->gpu_delete_count >= e->gpu_delete_cap) {
            int cap = e->gpu_delete_cap ? e->gpu_delete_cap * 2 : 256;
            unsigned int* q = (unsigned int*)realloc(e->gpu_delete_queue, (size_t)cap * sizeof(*q));
            if (q) { e->gpu_delete_queue = q; e->gpu_delete_cap = cap; }
        }
        if (e->gpu_delete_count < e->gpu_delete_cap)
            e->gpu_delete_queue[e->gpu_delete_count++] = texture->gpu_texture;
    }
    free(texture->pixels);
    free(texture->opaque_runs);
    free(texture);
}

LayerTexture* layer_texture_by_id(const LayerEngine* e, int id) {
    if (!e || id <= 0) return NULL;
    int slot = (id - 1) % MAX_LAYERS;
    if (slot >= e->texture_handle_count) return NULL;
    LayerTexture* t = e->texture_handles[slot];
    return t && t->handle == id ? t : NULL;
}

/* Bind t to a texture id: a freed slot first (next generation), else a new
 * one. fresh_only: GL surfaces keep generation 0, since their id doubles as
 * the slot index (AppGLSurface.texture_handle). */
static int texture_attach(LayerEngine* e, LayerTexture* t, int fresh_only) {
    int slot;
    if (!fresh_only && e->texture_free_count > 0) {
        slot = e->texture_free[--e->texture_free_count];
        e->texture_gen[slot] = (uint16_t)((e->texture_gen[slot] + 1) % LAYER_TEXTURE_GENERATIONS);
    } else if (e->texture_handle_count < MAX_LAYERS) {
        slot = e->texture_handle_count++;
        e->texture_gen[slot] = 0;
    } else {
        return 0;
    }
    t->handle = slot + 1 + (int)e->texture_gen[slot] * MAX_LAYERS;
    e->texture_handles[slot] = t;
    e->texture_live++;
    return t->handle;
}

int layer_engine_free_texture(LayerEngine* e, int texture_id) {
    LayerTexture* t = layer_texture_by_id(e, texture_id);
    /* A GL surface's texture belongs to the surface. */
    if (!t || t->gl_surface_handle) return 0;
    int slot = (texture_id - 1) % MAX_LAYERS;
    e->texture_handles[slot] = NULL;
    e->texture_free[e->texture_free_count++] = slot;
    e->texture_live--;
    /* Drop the id's reference. A layer still showing the texture keeps its
     * own until it is rebound, re-declared or released; then it goes. */
    t->handle = 0;
    release_texture(e, t);
    e->dirty = 1;
    return 1;
}

int layer_engine_texture_valid(const LayerEngine* e, int texture_id) {
    return layer_texture_by_id(e, texture_id) != NULL;
}

int layer_engine_texture_count(const LayerEngine* e, int* live_ids) {
    int n = 0;
    if (e) for (const LayerTexture* t = e->textures; t; t = t->next) n++;
    if (live_ids) *live_ids = e ? e->texture_live : 0;
    return n;
}

static uint32_t hash_bytes(uint32_t h, const void* data, size_t n) {
    const unsigned char* p = (const unsigned char*)data;
    while (n--) { h ^= *p++; h *= 16777619u; }
    return h;
}

static uint32_t layer_key_hash(const char* owner, const char* key) {
    uint32_t h = 2166136261u;
    size_t owner_n = owner ? strnlen(owner, OWNER_LEN - 1) : 0;
    size_t key_n = key ? strnlen(key, KEY_LEN - 1) : 0;
    h = hash_bytes(h, owner ? owner : "", owner_n);
    const unsigned char separator = 0xff;
    h = hash_bytes(h, &separator, 1);
    h = hash_bytes(h, key ? key : "", key_n);
    return h ? h : 1;
}

static uint32_t card_hash(const LayerCardSpec* c) {
    uint32_t h = 2166136261u;
    h = hash_bytes(h, &c->w, sizeof(c->w));
    h = hash_bytes(h, &c->h, sizeof(c->h));
    h = hash_bytes(h, &c->radius, sizeof(c->radius));
    h = hash_bytes(h, &c->font_size, sizeof(c->font_size));
    h = hash_bytes(h, &c->metric, sizeof(c->metric));
    h = hash_bytes(h, &c->icon, sizeof(c->icon));
    h = hash_bytes(h, &c->filter, sizeof(c->filter));
    h = hash_bytes(h, &c->fill, sizeof(c->fill));
    h = hash_bytes(h, &c->border, sizeof(c->border));
    h = hash_bytes(h, &c->label_color, sizeof(c->label_color));
    if (c->label) h = hash_bytes(h, c->label, strlen(c->label));
    return h;
}

static int find_layer(LayerEngine* e, const char* owner, const char* key) {
    if (!e || !e->map_slots || !owner || !key) return -1;
    uint32_t hash = layer_key_hash(owner, key);
    int mask = LAYER_MAP_CAP - 1;
    for (int probe = 0; probe < LAYER_MAP_CAP; probe++) {
        int map_i = (int)((hash + (uint32_t)probe) & (uint32_t)mask);
        int slot = e->map_slots[map_i];
        if (slot == MAP_EMPTY) return -1;
        if (slot >= 0 && !strcmp(e->layers[slot].owner, owner) &&
            !strcmp(e->layers[slot].key, key)) return slot;
    }
    return -1;
}

static int layer_map_insert(LayerEngine* e, int slot) {
    if (!e || !e->map_slots || slot < 0 || slot >= MAX_LAYERS) return 0;
    Layer* l = &e->layers[slot];
    uint32_t hash = layer_key_hash(l->owner, l->key);
    int mask = LAYER_MAP_CAP - 1;
    int first_tombstone = -1;
    for (int probe = 0; probe < LAYER_MAP_CAP; probe++) {
        int map_i = (int)((hash + (uint32_t)probe) & (uint32_t)mask);
        int found = e->map_slots[map_i];
        if (found == MAP_TOMBSTONE && first_tombstone < 0) first_tombstone = map_i;
        if (found != MAP_EMPTY) continue;
        if (first_tombstone >= 0) {
            map_i = first_tombstone;
            e->map_tombstones--;
        }
        e->map_slots[map_i] = slot;
        l->map_index = map_i;
        return 1;
    }
    if (first_tombstone >= 0) {
        e->map_slots[first_tombstone] = slot;
        e->map_tombstones--;
        l->map_index = first_tombstone;
        return 1;
    }
    return 0;
}

static void layer_map_rebuild(LayerEngine* e) {
    if (!e || !e->map_slots) return;
    for (int i = 0; i < LAYER_MAP_CAP; i++) e->map_slots[i] = MAP_EMPTY;
    e->map_tombstones = 0;
    for (int i = 0; i < e->count; i++) layer_map_insert(e, e->active_slots[i]);
}

static void layer_map_remove(LayerEngine* e, Layer* l) {
    if (!e || !l || !e->map_slots) return;
    int map_i = l->map_index;
    if (map_i >= 0 && map_i < LAYER_MAP_CAP && e->map_slots[map_i] >= 0) {
        e->map_slots[map_i] = MAP_TOMBSTONE;
        e->map_tombstones++;
    }
}

static float eased(float t, int ease) {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    if (ease == LAYER_EASE_IN_OUT) return t * t * (3.0f - 2.0f * t);
    if (ease == LAYER_EASE_OUT) { float u = 1.0f - t; return 1.0f - u * u * u; }
    if (ease == LAYER_EASE_SPRING) {
        float v = 1.0f - expf(-6.5f * t) * cosf(10.0f * t);
        return v;
    }
    return t;
}

int advance_layer(Layer* l, int64_t now_ms) {
    int changed = 0;
    for (int f = 0; f < 5; f++) {
        LayerAnim* a = &l->anim[f];
        if (!a->active) continue;
        float t = a->duration_ms > 0 ? (float)(now_ms - a->start_ms) / a->duration_ms : 1.0f;
        if (t >= 1.0f) {
            l->present[f] = a->to;
            a->active = 0;
        } else {
            l->present[f] = a->from + (a->to - a->from) * eased(t, a->ease);
        }
        changed = 1;
    }
    return changed;
}

int any_active(const LayerEngine* e) {
    if (e->swipe_dragging || e->swipe_anim.active || e->swipe_commit_pending ||
        e->swipe_transition_active || e->view_active)
        return 1;
    if (e->field_anim_count > 0) return 1;
    if (e->shared_control &&
        __atomic_load_n(&e->shared_control[1], __ATOMIC_ACQUIRE) != e->patch_tail) return 1;
    for (int i = 0; i < e->count; i++) {
        Layer* l = &e->layers[e->active_slots[i]];
        for (int f = 0; f < 5; f++) if (l->anim[f].active) return 1;
    }
    return 0;
}

static void fill_chevron(FrameBuffer* fb, int right, uint32_t color) {
    int cx = fb->w / 2, cy = fb->h / 2;
    int s = fb->w < fb->h ? fb->w : fb->h;
    int r = s / 2;
    int lw = (int)roundf(s / 12.0f);
    if (lw < 2) lw = 2;
    float ihw = lw / 2.0f;
    int vy = (int)floorf(r * 0.8f), hx = (int)floorf(r * 0.45f);
    float x1 = (float)(cx + hx), y1 = (float)(cy - vy);
    float x2 = (float)(cx - hx), y2 = (float)cy;
    float dx = x2 - x1, dy = y2 - y1;
    float len = sqrtf(dx * dx + dy * dy);
    if (len < 1.0f) len = 1.0f;
    float nx = -dy / len * ihw, ny = dx / len * ihw;
    int q[8] = {
        (int)roundf(x1 + nx), (int)roundf(y1 + ny),
        (int)roundf(x2 + nx), (int)roundf(y2 + ny),
        (int)roundf(x2 - nx), (int)roundf(y2 - ny),
        (int)roundf(x1 - nx), (int)roundf(y1 - ny)
    };
    int top[8], bottom[8];
    for (int i = 0; i < 4; i++) {
        int x = q[i * 2], y = q[i * 2 + 1];
        top[i * 2] = right ? 2 * cx - x : x;
        top[i * 2 + 1] = y;
        bottom[i * 2] = top[i * 2];
        bottom[i * 2 + 1] = 2 * cy - y;
    }
    fb_fill_polygon(fb, top, 4, color);
    fb_fill_polygon(fb, bottom, 4, color);
    fb_fill_circle(fb, cx + (right ? hx : -hx), cy,
                   (int)ceilf(ihw), color);
}

static uint32_t texture_signature(const Layer* l) {
    uint32_t h = 2166136261u;
    h = hash_bytes(h, &l->w, sizeof(l->w));
    h = hash_bytes(h, &l->h, sizeof(l->h));
    h = hash_bytes(h, &l->radius, sizeof(l->radius));
    h = hash_bytes(h, &l->font_size, sizeof(l->font_size));
    h = hash_bytes(h, &l->icon, sizeof(l->icon));
    h = hash_bytes(h, &l->fill, sizeof(l->fill));
    h = hash_bytes(h, &l->border, sizeof(l->border));
    h = hash_bytes(h, &l->label_color, sizeof(l->label_color));
    h = hash_bytes(h, l->label, strnlen(l->label, sizeof(l->label)));
    return h ? h : 1;
}

static void rebuild_texture(LayerEngine* e, Layer* l) {
    uint32_t signature = texture_signature(l);
    for (LayerTexture* cached = e->textures; cached; cached = cached->next) {
        if (cached->signature != signature || cached->w != l->w || cached->h != l->h ||
            cached->radius != l->radius || cached->font_size != l->font_size ||
            cached->icon != l->icon || cached->fill != l->fill ||
            cached->border != l->border || cached->label_color != l->label_color ||
            strcmp(cached->label, l->label))
            continue;
        cached->refs++;
        release_texture(e, l->content);
        l->content = cached;
        return;
    }
    LayerTexture* content = (LayerTexture*)calloc(1, sizeof(*content));
    if (!content) {
        release_texture(e, l->content);
        l->content = NULL;
        return;
    }
    content->pixels = (uint32_t*)calloc((size_t)l->w * l->h, sizeof(uint32_t));
    if (!content->pixels) {
        free(content);
        release_texture(e, l->content);
        l->content = NULL;
        return;
    }
    content->signature = signature;
    content->serial = layer_texture_serial();
    content->w = l->w;
    content->h = l->h;
    content->radius = l->radius;
    content->font_size = l->font_size;
    content->icon = l->icon;
    content->fill = l->fill;
    content->border = l->border;
    content->label_color = l->label_color;
    snprintf(content->label, sizeof(content->label), "%s", l->label);
    content->gpu_dirty = 1;
    content->refs = 1;
    content->next = e->textures;
    e->textures = content;
    FrameBuffer tex = {0};
    tex.pixels = content->pixels; tex.w = l->w; tex.h = l->h;
    if (l->icon == LAYER_ICON_CHEVRON_LEFT ||
        l->icon == LAYER_ICON_CHEVRON_RIGHT) {
        fill_chevron(&tex, l->icon == LAYER_ICON_CHEVRON_RIGHT,
                     l->label_color);
    } else {
        int r = l->radius;
        if (r < 0) r = 0;
        if (r * 2 > l->w) r = l->w / 2;
        if (r * 2 > l->h) r = l->h / 2;
        fb_fill_round_rect(&tex, 0, 0, l->w, l->h, r, l->border);
        if (l->w > 6 && l->h > 6)
            fb_fill_round_rect(&tex, 3, 3, l->w - 6, l->h - 6,
                               r > 3 ? r - 3 : 0, l->fill);
    }
    if (!l->icon && e->font && l->label[0]) {
        float old_size = font_get_size(e->font);
        font_set_size(e->font, (float)l->font_size);
        TextMetrics m = font_measure_text(e->font, l->label);
        font_render_text(e->font, &tex, l->label,
                         (l->w - m.w) / 2, (l->h - m.h) / 2,
                         l->label_color, 1.0f);
        if (old_size > 0) font_set_size(e->font, old_size);
    }
    release_texture(e, l->content);
    l->content = content;
}

LayerEngine* layer_engine_create(FrameBuffer* fb, FontRenderer* font) {
    LayerEngine* e = (LayerEngine*)calloc(1, sizeof(*e));
    if (!e) return NULL;
    pthread_mutexattr_t mutex_attr;
    pthread_mutexattr_init(&mutex_attr);
    pthread_mutexattr_settype(&mutex_attr, PTHREAD_MUTEX_RECURSIVE);
    if (pthread_mutex_init(&e->mutex, &mutex_attr) == 0) e->mutex_initialized = 1;
    pthread_mutexattr_destroy(&mutex_attr);
    if (e->mutex_initialized) pthread_cond_init(&e->render_cond, NULL);
    e->layers = (Layer*)calloc(MAX_LAYERS, sizeof(Layer));
    e->active_slots = (int*)malloc(MAX_LAYERS * sizeof(int));
    e->free_slots = (int*)malloc(MAX_LAYERS * sizeof(int));
    e->map_slots = (int*)malloc(LAYER_MAP_CAP * sizeof(int));
    e->order = (int*)malloc(MAX_LAYERS * sizeof(int));
    e->sort_keys = (uint64_t*)malloc(MAX_LAYERS * sizeof(uint64_t));
    e->instance_data = (float*)malloc((size_t)MAX_LAYERS * INSTANCE_FLOATS *
                                       sizeof(float));
    size_t field_values = (size_t)LAYER_FIELD_COUNT * LAYER_MAX_LAYERS;
    e->model_fields = (float*)calloc(field_values, sizeof(float));
    e->present_fields = (float*)calloc(field_values, sizeof(float));
    e->present_spare = (float*)calloc(field_values, sizeof(float));
    e->patches = (LayerPatch*)calloc(LAYER_PATCH_CAPACITY, sizeof(LayerPatch));
    e->shared_control = (uint32_t*)calloc(8, sizeof(uint32_t));
    e->field_anims = (FieldAnim*)calloc(LAYER_ANIM_CAPACITY, sizeof(FieldAnim));
    e->field_anim_index = (int*)malloc(field_values * sizeof(int));
    e->texture_handles = (LayerTexture**)calloc(MAX_LAYERS, sizeof(LayerTexture*));
    e->texture_free = (int*)calloc(MAX_LAYERS, sizeof(int));
    e->texture_gen = (uint16_t*)calloc(MAX_LAYERS, sizeof(uint16_t));
    e->gpu_delete_cap = 1024;
    e->gpu_delete_queue = (unsigned int*)calloc((size_t)e->gpu_delete_cap, sizeof(unsigned int));
    e->gl_buffers = (AppGLBuffer*)calloc(GL_RESOURCE_CAP, sizeof(AppGLBuffer));
    e->gl_programs = (AppGLProgram*)calloc(GL_RESOURCE_CAP, sizeof(AppGLProgram));
    e->gl_surfaces = (AppGLSurface*)calloc(GL_RESOURCE_CAP, sizeof(AppGLSurface));
    e->gl_uniform_handles = (AppGLUniform*)calloc(GL_RESOURCE_CAP, sizeof(AppGLUniform));
    e->gl_commands = (uint32_t*)calloc((size_t)GL_COMMAND_CAP * 4, sizeof(uint32_t));
    e->gl_repeat_cmds = (uint32_t*)calloc((size_t)GL_REPEAT_CAP * 4, sizeof(uint32_t));
    e->gl_uniform_values = (float*)calloc(GL_UNIFORM_FLOAT_CAP, sizeof(float));
    e->gl_control_words = (uint32_t*)calloc(8, sizeof(uint32_t));
    if (!e->layers || !e->active_slots || !e->free_slots || !e->map_slots ||
        !e->order || !e->sort_keys || !e->instance_data || !e->model_fields ||
        !e->present_fields || !e->present_spare || !e->patches ||
        !e->shared_control || !e->field_anims || !e->field_anim_index ||
        !e->texture_handles || !e->texture_free || !e->texture_gen ||
        !e->gpu_delete_queue || !e->gl_buffers ||
        !e->gl_programs || !e->gl_surfaces || !e->gl_uniform_handles ||
        !e->gl_commands || !e->gl_uniform_values || !e->gl_control_words ||
        !e->gl_repeat_cmds) {
        layer_engine_destroy(e);
        return NULL;
    }
    for (size_t i = 0; i < field_values; i++) e->field_anim_index[i] = -1;
    for (int i = 0; i < LAYER_MAP_CAP; i++) e->map_slots[i] = MAP_EMPTY;
    for (int i = 0; i < MAX_LAYERS; i++) e->free_slots[i] = MAX_LAYERS - 1 - i;
    e->free_count = MAX_LAYERS;
    e->order_dirty = 1;
    e->fb = fb; e->font = font;
    e->ink_min_frame_ms = 100;
    e->damage_enabled = 1;
    e->damage_stale = 1;
    return e;
}

void layer_engine_destroy(LayerEngine* e) {
    if (!e) return;
    layer_engine_gpu_detach(e);
    while (e->textures) {
        LayerTexture* next = e->textures->next;
        free(e->textures->pixels);
        free(e->textures->opaque_runs);
        free(e->textures);
        e->textures = next;
    }
    for (int i = 0; i < e->gl_buffer_count; i++) {
        free(e->gl_buffers[i].values);
        free(e->gl_buffers[i].indices);
    }
    for (int i = 0; i < e->gl_program_count; i++) {
        free(e->gl_programs[i].vertex_source);
        free(e->gl_programs[i].fragment_source);
    }
    free(e->view_targets);
    free(e->layers);
    free(e->active_slots);
    free(e->free_slots);
    free(e->map_slots);
    free(e->order);
    free(e->sort_keys);
    free(e->instance_data);
    free(e->model_fields);
    free(e->present_fields);
    free(e->present_spare);
    free(e->patches);
    free(e->shared_control);
    free(e->field_anims);
    free(e->field_anim_index);
    free(e->texture_handles);
    free(e->texture_free);
    free(e->texture_gen);
    free(e->axis_cols);
    free(e->axis_rows);
    free(e->front);
    free(e->gpu_delete_queue);
    free(e->gl_buffers);
    free(e->gl_programs);
    free(e->gl_surfaces);
    free(e->gl_uniform_handles);
    free(e->gl_commands);
    free(e->gl_uniform_values);
    free(e->gl_control_words);
    free(e->gl_repeat_cmds);
    free(e->base);
    free(e->swipe_snapshot_cpu);
    free(e->swipe_incoming_cpu);
    if (e->mutex_initialized) {
        pthread_cond_destroy(&e->render_cond);
        pthread_mutex_destroy(&e->mutex);
    }
    free(e);
}

void layer_engine_app_lock(LayerEngine* e) {
    if (e && e->mutex_initialized) pthread_mutex_lock(&e->mutex);
}

void layer_engine_app_unlock(LayerEngine* e) {
    if (!e || !e->mutex_initialized) return;
    if (e->frame_parked && e->frame_kick && layer_engine_wants_frames(e)) e->frame_kick(e);
    pthread_mutex_unlock(&e->mutex);
}

static void release_layer_slot(LayerEngine* e, int slot) {
    if (!e || slot < 0 || slot >= MAX_LAYERS) return;
    Layer* l = &e->layers[slot];
    int active_i = l->active_index;
    if (active_i < 0 || active_i >= e->count || e->active_slots[active_i] != slot)
        return;
    layer_map_remove(e, l);
    /* A freed parent must not keep children: its slot is reused, and they
     * would follow whatever layer lands there. They go back to top level
     * (screen space). Only scanned when the layer has children. */
    if (l->parent_slot >= 0 && l->parent_slot < MAX_LAYERS)
        e->layers[l->parent_slot].child_count--;
    if (l->child_count > 0) {
        for (int i = 0; i < e->count; i++) {
            Layer* c = &e->layers[e->active_slots[i]];
            if (c->parent_slot == slot) { c->parent_slot = -1; c->damage_force = 1; }
        }
        e->dirty = 1;
    }
    /* Drop this slot's animations through the field index, not by scanning the
     * whole record array: releasing a 16K-layer scene while tens of thousands
     * of field animations are live is O(layers x anims) that way, which is
     * seconds of frozen UI thread on a page change. */
    for (int f = 0; f < (int)LAYER_FIELD_COUNT; f++) {
        size_t fi = (size_t)f * LAYER_MAX_LAYERS + slot;
        int ai = e->field_anim_index[fi];
        if (ai >= 0 && ai < e->field_anim_count) {
            e->field_anim_index[fi] = -1;
            FieldAnim moved = e->field_anims[--e->field_anim_count];
            if (ai < e->field_anim_count) {
                e->field_anims[ai] = moved;
                e->field_anim_index[(size_t)moved.field * LAYER_MAX_LAYERS +
                                    moved.slot] = ai;
            }
        }
        e->field_anim_index[fi] = -1;
        e->model_fields[fi] = e->present_fields[fi] = e->present_spare[fi] = 0;
    }
    release_texture(e, l->content);
    int last_slot = e->active_slots[e->count - 1];
    e->active_slots[active_i] = last_slot;
    e->layers[last_slot].active_index = active_i;
    e->count--;
    e->free_slots[e->free_count++] = slot;
    /* Whatever it covered is uncovered now. */
    if (l->damage_valid) damage_add(e, l->damage_box);
    memset(l, 0, sizeof(*l));
    l->active_index = -1;
    l->map_index = -1;
    e->order_dirty = 1;
    e->dirty = 1;
    if (e->map_tombstones > LAYER_MAP_CAP / 4) layer_map_rebuild(e);
}

/* A JS render no longer holds the lock from begin to end: the frame clock
 * (Android's GL thread) must keep a finger-driven swipe and the animations
 * moving while JS runs a slow render. Each env.layers call locks for itself;
 * these two lock for the bookkeeping at either end. While in_render the clock
 * draws only what moves on its own (layer_gpu.c), not a half-declared scene. */
void layer_engine_begin_render(LayerEngine* e) {
    if (!e) return;
    layer_engine_app_lock(e);
    if (e->swipe_cleanup_on_render) {
        e->swipe_cleanup_on_render = 0;
        e->swipe_incoming_cached = 0;
        e->swipe_transition_active = 0;
        e->swipe_snapshot_valid = 0;
        e->swipe_x = 0;
        e->swipe_link_count = 0;
    }
    e->generation++;
    if (e->generation <= 0) e->generation = 1;
    e->in_render = 1;
    layer_engine_app_unlock(e);
}

static void swipe_band_lapse_trace(LayerEngine* e);
void layer_engine_end_render(LayerEngine* e) {
    if (!e) return;
    layer_engine_app_lock(e);
    for (int i = e->count - 1; i >= 0; i--) {
        int slot = e->active_slots[i];
        if (e->layers[slot].seen_generation == e->generation) continue;
        release_layer_slot(e, slot);
    }
    if (e->swipe_band_h && e->swipe_band_generation != e->generation) {
        e->swipe_band_h = 0;
        swipe_band_lapse_trace(e);
    }
    /* A tracked view lives as long as its owner keeps layers: a retained
     * tree's render that skips layout() re-declares nothing and keeps it. */
    if (e->view_count && !e->view_active && e->view_generation != e->generation) {
        int alive = 0;
        for (int i = 0; i < e->count && !alive; i++)
            alive = !strcmp(e->layers[e->active_slots[i]].owner, e->view_owner);
        if (!alive) e->view_count = 0;
    }
    e->in_render = 0;
    /* A page swipe is a scene of its own: with no layers it still needs base
     * kept and composed until it settles. */
    if (!e->count && !layer_swipe_visible(e)) {
        /* This was a full JS render, so the framebuffer already contains the
         * layer-free result. No follow-up native clear frame is required. */
        e->base_valid = 0;
        e->dirty = 0;
    }
    layer_engine_app_unlock(e);
}

/* The SoA bits behind each of the five legacy cx/cy/scale/rotation/opacity
 * fields, so a legacy write can take ownership back from a patch batch. */
static uint32_t soa_bits_for_legacy_field(int f) {
    if (f == 0) return 1u << LAYER_FIELD_POS_X;
    if (f == 1) return 1u << LAYER_FIELD_POS_Y;
    if (f == 2 || f == 3) return 0xffffu << LAYER_FIELD_MAT_0;
    if (f == 4) return 1u << LAYER_FIELD_OPACITY;
    return 0;
}

static void clear_soa_owner(Layer* l, int f) {
    l->soa_owned_mask &= ~soa_bits_for_legacy_field(f);
}

/* content_hash is the same for every card in a bulk declaration, and hashing a
 * spec (including its label) per layer is a measurable slice of a 16K grid.
 * Pass 0 to hash here, or a precomputed value from a caller that knows the
 * spec is identical across the run. */
static int card_impl(LayerEngine* e, const char* owner, const char* key,
                     const LayerCardSpec* c, const LayerTarget* initial,
                     uint32_t precomputed_hash) {
    if (!e || !owner || !key || !*key || !c || c->w <= 0 || c->h <= 0) return 0;
    int idx = find_layer(e, owner, key);
    int created = idx < 0;
    if (created) {
        if (e->free_count <= 0 || e->count >= MAX_LAYERS) return 0;
        idx = e->free_slots[--e->free_count];
        memset(&e->layers[idx], 0, sizeof(Layer));
        copy_str(e->layers[idx].owner, OWNER_LEN, owner);
        copy_str(e->layers[idx].key, KEY_LEN, key);
        e->layers[idx].model[2] = e->layers[idx].present[2] = 1.0f;
        e->layers[idx].model[4] = e->layers[idx].present[4] = 1.0f;
        e->layers[idx].active_index = e->count;
        e->layers[idx].map_index = -1;
        e->layers[idx].parent_slot = -1;
        e->active_slots[e->count++] = idx;
        if (!layer_map_insert(e, idx)) {
            e->count--;
            e->free_slots[e->free_count++] = idx;
            memset(&e->layers[idx], 0, sizeof(Layer));
            return 0;
        }
        e->order_dirty = 1;
        e->layers[idx].legacy_dirty = 1;
        set_identity_fields_zeroed(e->model_fields, idx);
        set_identity_fields_zeroed(e->present_fields, idx);
        set_identity_fields_zeroed(e->present_spare, idx);
    }
    Layer* l = &e->layers[idx];
    l->seen_generation = e->generation;
    /* The widget that owns this layer was placed somewhere else since the
     * last declaration (a retained child whose host dropped its header after
     * the first frame). Its cx/cy are widget-local, so the layout re-declares
     * the same values and sends no to(); a layer to() has moved no longer
     * re-seeds from card(). Without this its hit zone stayed where the child
     * used to be: app.map's Back in app.modal_host answered 79px below the
     * button. Root layers only: a child layer rides its parent. */
    if (c->has_origin) {
        if (!created && l->has_origin && l->parent_slot < 0 &&
            (l->origin_x != c->origin_x || l->origin_y != c->origin_y)) {
            float d[2] = { c->origin_x - l->origin_x, c->origin_y - l->origin_y };
            for (int f = 0; f < 2; f++) {
                if (d[f] == 0) continue;
                l->model[f] += d[f]; l->present[f] += d[f]; l->seed[f] += d[f];
                l->anim[f].from += d[f]; l->anim[f].to += d[f];
            }
            l->legacy_dirty = 1;
            e->dirty = 1;
        }
        l->origin_x = c->origin_x; l->origin_y = c->origin_y; l->has_origin = 1;
    }
    copy_str(l->hit, sizeof(l->hit), c->hit);
    copy_str(l->route_owner, sizeof(l->route_owner), c->route_owner);
    if (l->z != c->z) e->order_dirty = 1;
    l->z = c->z;
    uint32_t h = precomputed_hash ? precomputed_hash : card_hash(c);
    if (created || h != l->content_hash) {
        l->w = c->w; l->h = c->h; l->radius = c->radius;
        l->font_size = c->font_size > 0 ? c->font_size : 24;
        l->metric = c->metric; l->icon = c->icon; l->filter = c->filter;
        l->fill = c->fill; l->border = c->border; l->label_color = c->label_color;
        copy_str(l->label, sizeof(l->label), c->label);
        if (l->metric == LAYER_METRIC_FPS && e->fps_label > 0)
            snprintf(l->label, sizeof(l->label), "%d FPS  %d UPD",
                     e->present_label ? e->present_label : e->fps_label,
                     e->update_label);
        else if (l->metric == LAYER_METRIC_PERF && e->fps_label > 0)
            snprintf(l->label, sizeof(l->label), "%dL  %d FPS  %d UPD  P95 %dms",
                     e->count, e->present_label ? e->present_label : e->fps_label,
                     e->update_label, e->frame_p95_label);
        l->content_hash = h;
        l->legacy_dirty = 1;
        rebuild_texture(e, l);
        e->dirty = 1;
    }
    /* The initial is a declared value, not a one-shot creation argument: a key
     * re-declared with a *different* initial re-seeds. That is what makes two
     * call sites sharing one key (a badge, a header title) behave — the newest
     * declaration wins, instead of the layer silently keeping wherever the
     * first caller happened to put it, which reads as "my card() was ignored".
     *
     * Three limits keep this from stomping animation. Only fields the caller
     * actually wrote count (seed_mask), so a defaulted cx never re-seeds.
     * Only a *changed* value counts, so re-declaring the same layout every
     * frame is inert. And once anything else drives the field — to(), or a
     * patch batch owning the SoA slot — the declaration stops seeding it for
     * good: card() declares content, and whoever moves the layer keeps it.
     * The declarative layout in _stdlib depends on that last rule: it
     * re-declares each card at its new center and lets to() animate there. */
    if (initial) {
        float vals[5] = { initial->cx, initial->cy, initial->scale,
                          initial->rotation, initial->opacity };
        for (int f = 0; f < 5; f++) {
            if (!(initial->mask & (1u << f))) continue;
            int declared = (initial->seed_mask & (1u << f)) != 0;
            int changed = !(l->seeded_mask & (1u << f)) || l->seed[f] != vals[f];
            int driven = (l->moved_mask & (1u << f)) ||
                         (l->soa_owned_mask & soa_bits_for_legacy_field(f));
            l->seed[f] = vals[f];
            l->seeded_mask |= (uint8_t)(1u << f);
            if (!created && !(declared && changed && !driven)) continue;
            l->model[f] = l->present[f] = vals[f];
            l->anim[f].active = 0;
            if (!created) { l->legacy_dirty = 1; e->dirty = 1; }
        }
    }
    sync_legacy_fields(e, idx);
    return 1;
}

static ViewTarget* view_target_for(LayerEngine* e, int slot);
static int view_resolve(LayerEngine* e, ViewTarget* t);
static void view_apply(LayerEngine* e, ViewTarget* t);

int layer_engine_to(LayerEngine* e, const char* owner, const char* key,
                    const LayerTarget* t, int64_t now_ms) {
    if (!e || !t) return 0;
    int idx = find_layer(e, owner ? owner : "", key ? key : "");
    if (idx < 0) return 0;
    Layer* l = &e->layers[idx];
    advance_layer(l, now_ms);
    int duration_ms = layer_ink(e) ? 0 : t->duration_ms;
    float vals[5] = { t->cx, t->cy, t->scale, t->rotation, t->opacity };
    /* A layer the view tracker is moving: JS's pose is where it belongs at
     * the tracker's reference state (layer_engine_view_rebase), and the
     * pinch keeps moving it from there. */
    ViewTarget* vt = e->view_active ? view_target_for(e, idx) : NULL;
    int vn = vt ? (vt->mode == 1 ? 3 : 2) : 0;
    if (vt && view_resolve(e, vt)) {
        for (int f = 0; f < vn; f++)
            if (t->mask & (1u << f)) vt->base[f] = vals[f];
    } else {
        vt = NULL;
        vn = 0;
    }
    for (int f = 0; f < 5; f++) {
        if (!(t->mask & (1u << f))) continue;
        if (f < vn) continue;
        clear_soa_owner(l, f);
        /* This field now belongs to whoever calls to(); card() declarations
         * stop re-seeding it. */
        l->moved_mask |= (uint8_t)(1u << f);
        l->model[f] = vals[f];
        LayerAnim* a = &l->anim[f];
        if (duration_ms <= 0) {
            l->present[f] = vals[f]; a->active = 0;
        } else {
            a->from = l->present[f]; a->to = vals[f]; a->start_ms = now_ms;
            a->duration_ms = duration_ms; a->ease = t->ease; a->active = 1;
        }
    }
    sync_legacy_fields(e, idx);
    if (vt) view_apply(e, vt);
    e->dirty = 1;
    return 1;
}

int advance_field_anims(LayerEngine* e, int64_t now_ms) {
    int changed = 0;
    for (int i = e->field_anim_count - 1; i >= 0; i--) {
        FieldAnim* a = &e->field_anims[i];
        size_t fi = (size_t)a->field * LAYER_MAX_LAYERS + a->slot;
        float t = a->duration_ms > 0
                ? (float)((double)now_ms - a->start_ms) / a->duration_ms : 1.0f;
        int done = t >= 1.0f;
        e->present_fields[fi] = done ? a->to
            : a->from + (a->to - a->from) * eased(t, a->ease);
        changed = 1;
        if (!done) continue;
        e->field_anim_index[fi] = -1;
        FieldAnim moved = e->field_anims[--e->field_anim_count];
        if (i < e->field_anim_count) {
            e->field_anims[i] = moved;
            e->field_anim_index[(size_t)moved.field * LAYER_MAX_LAYERS + moved.slot] = i;
        }
    }
    return changed;
}

static void apply_field_patch(LayerEngine* e, const LayerPatch* patch, int64_t now_ms) {
    unsigned slot = patch->slot_field & 0xffffu;
    unsigned field = (patch->slot_field >> 16) & 0xffu;
    if (slot >= LAYER_MAX_LAYERS || field >= LAYER_FIELD_COUNT) return;
    Layer* l = &e->layers[slot];
    if (l->active_index < 0 || l->active_index >= e->count ||
        e->active_slots[l->active_index] != (int)slot) return;
    size_t fi = (size_t)field * LAYER_MAX_LAYERS + slot;
    e->model_fields[fi] = patch->to;
    l->soa_owned_mask |= 1u << field;
    int ai = e->field_anim_index[fi];
    if (patch->duration_ms <= 0 || layer_ink(e)) {
        e->present_fields[fi] = patch->to;
        if (ai >= 0) {
            e->field_anim_index[fi] = -1;
            FieldAnim moved = e->field_anims[--e->field_anim_count];
            if (ai < e->field_anim_count) {
                e->field_anims[ai] = moved;
                e->field_anim_index[(size_t)moved.field * LAYER_MAX_LAYERS + moved.slot] = ai;
            }
        }
        return;
    }
    if (ai < 0) {
        if (e->field_anim_count >= (int)LAYER_ANIM_CAPACITY) {
            LOGE("animation capacity exhausted; snapping slot=%u field=%u", slot, field);
            e->present_fields[fi] = patch->to;
            return;
        }
        ai = e->field_anim_count++;
        e->field_anim_index[fi] = ai;
    }
    FieldAnim* a = &e->field_anims[ai];
    a->slot = (uint16_t)slot;
    a->field = (uint16_t)field;
    a->from = e->present_fields[fi];
    a->to = patch->to;
    a->start_ms = (double)now_ms;
    a->duration_ms = patch->duration_ms;
    a->ease = (uint8_t)(patch->ease <= LAYER_EASE_SPRING
                       ? patch->ease : LAYER_EASE_IN_OUT);
}

uint32_t* layer_engine_patch_words(LayerEngine* e, size_t* word_count) {
    if (word_count) *word_count = e ? LAYER_PATCH_CAPACITY * 4u : 0;
    return e ? (uint32_t*)e->patches : NULL;
}

float* layer_engine_present_fields(LayerEngine* e, size_t* float_count) {
    if (float_count) *float_count = e ? LAYER_FIELD_COUNT * LAYER_MAX_LAYERS : 0;
    return e ? e->present_fields : NULL;
}

uint32_t* layer_engine_shared_control(LayerEngine* e, size_t* word_count) {
    if (word_count) *word_count = e ? 8 : 0;
    return e ? e->shared_control : NULL;
}

int layer_engine_slot(LayerEngine* e, const char* owner, const char* key) {
    return find_layer(e, owner ? owner : "", key ? key : "");
}

int drain_field_patches(LayerEngine* e, int64_t now_ms) {
    uint32_t head = __atomic_load_n(&e->shared_control[1], __ATOMIC_ACQUIRE);
    uint32_t pending = head - e->patch_tail;
    if (pending > LAYER_PATCH_CAPACITY) {
        e->shared_control[3] += pending - LAYER_PATCH_CAPACITY;
        e->patch_tail = head - LAYER_PATCH_CAPACITY;
        pending = LAYER_PATCH_CAPACITY;
        LOGE("patch ring overflow; retained newest %u entries", pending);
    }
    while (e->patch_tail != head) {
        apply_field_patch(e, &e->patches[e->patch_tail & (LAYER_PATCH_CAPACITY - 1u)],
                          now_ms);
        e->patch_tail++;
    }
    e->shared_control[2] = e->patch_tail;
    return (int)pending;
}

int layer_engine_commit(LayerEngine* e, uint32_t head, int64_t now_ms) {
    (void)now_ms;
    if (!e) return 0;
    uint32_t pending = head - e->patch_tail;
    if (pending > LAYER_PATCH_CAPACITY) pending = LAYER_PATCH_CAPACITY;
    /* Release publication point. The render worker is the sole PRESENT/ANIM
     * writer; software drains at the same point in its frame function. */
    __atomic_store_n(&e->shared_control[1], head, __ATOMIC_RELEASE);
    /* Called without the engine lock (see js_layers_commit): a relaxed store,
     * because the flag only has to become visible, and the release above
     * already orders the patch payload. */
    if (pending > 0) {
        __atomic_store_n(&e->dirty, 1, __ATOMIC_RELAXED);
        /* One app-driven update, whatever it carries: this is the number the
         * loupe throttle and the JS render loop actually control. */
        __atomic_fetch_add(&e->update_events, 1, __ATOMIC_RELAXED);
    }
    return (int)pending;
}

int layer_engine_active_anims(const LayerEngine* e) {
    return e ? e->field_anim_count : 0;
}

int layer_engine_configure_node(LayerEngine* e, const char* owner,
                                const char* key, const LayerNodeConfig* c) {
    if (!e || !c) return 0;
    int slot = find_layer(e, owner ? owner : "", key ? key : "");
    if (slot < 0) return 0;
    Layer* l = &e->layers[slot];
    int parent = -1;
    if (c->parent_key && c->parent_key[0]) {
        const char* po = c->parent_owner ? c->parent_owner : (owner ? owner : "");
        parent = find_layer(e, po, c->parent_key);
        if (parent == slot) return 0;
        for (int p = parent, depth = 0; p >= 0 && depth < 64; depth++) {
            if (p == slot) return 0;
            p = e->layers[p].parent_slot;
        }
    }
    if (l->parent_slot != parent) {
        if (l->parent_slot >= 0) e->layers[l->parent_slot].child_count--;
        if (parent >= 0) e->layers[parent].child_count++;
    }
    l->parent_slot = parent;
    SOA(e->model_fields, LAYER_FIELD_ANCHOR_X, slot) =
        SOA(e->present_fields, LAYER_FIELD_ANCHOR_X, slot) = c->anchor_x;
    SOA(e->model_fields, LAYER_FIELD_ANCHOR_Y, slot) =
        SOA(e->present_fields, LAYER_FIELD_ANCHOR_Y, slot) = c->anchor_y;
    l->soa_owned_mask |= (1u << LAYER_FIELD_ANCHOR_X) |
                         (1u << LAYER_FIELD_ANCHOR_Y);
    if (c->has_matrix) {
        for (int i = 0; i < 16; i++) {
            int field = LAYER_FIELD_MAT_0 + i;
            SOA(e->model_fields, field, slot) =
                SOA(e->present_fields, field, slot) = c->matrix[i];
            l->soa_owned_mask |= 1u << field;
        }
    }
    l->clip_enabled = c->clip_enabled;
    l->clip_x = c->clip_x; l->clip_y = c->clip_y;
    l->clip_w = c->clip_w; l->clip_h = c->clip_h;
    e->dirty = 1;
    return 1;
}

int layer_engine_texture_rgba(LayerEngine* e, int w, int h,
                              const void* pixels, size_t byte_length) {
    if (!e || !pixels || w <= 0 || h <= 0 || byte_length < (size_t)w * h * 4 ||
        (e->texture_handle_count >= MAX_LAYERS && !e->texture_free_count))
        return 0;
    LayerTexture* t = (LayerTexture*)calloc(1, sizeof(*t));
    if (!t) return 0;
    t->pixels = (uint32_t*)malloc((size_t)w * h * 4);
    if (!t->pixels) { free(t); return 0; }
    memcpy(t->pixels, pixels, (size_t)w * h * 4);
    t->w = w; t->h = h; t->gpu_dirty = 1; t->refs = 1;
    t->serial = layer_texture_serial();
    texture_attach(e, t, 0);
    t->signature = 0x80000000u | (uint32_t)t->handle;
    t->next = e->textures; e->textures = t;
    return t->handle;
}

int layer_engine_texture_update_rgba(LayerEngine* e, int texture_id,
                                     int w, int h, const void* pixels,
                                     size_t byte_length) {
    if (!e || !pixels || w <= 0 || h <= 0 || byte_length < (size_t)w*h*4) return 0;
    LayerTexture* t = layer_texture_by_id(e, texture_id);
    if (!t || t->gl_surface_handle) return 0;
    size_t bytes = (size_t)w*h*4;
    /* Same size: find the rows the repaint changed, so the GPU upload (a
     * 2 MPx overlay is 13-26 ms of glTexImage2D on a phone) sends only
     * those. Nothing changed: nothing to upload or damage. */
    int same = t->pixels && t->w == w && t->h == h;
    int y0 = 0, y1 = h;
    if (same) {
        size_t row = (size_t)w * 4;
        const uint8_t* src = (const uint8_t*)pixels;
        const uint8_t* old = (const uint8_t*)t->pixels;
        while (y0 < h && !memcmp(src + y0 * row, old + y0 * row, row)) y0++;
        if (y0 == h) return texture_id;
        while (y1 > y0 && !memcmp(src + (y1 - 1) * row, old + (y1 - 1) * row, row)) y1--;
        memcpy(t->pixels + (size_t)y0 * w, src + y0 * row, (size_t)(y1 - y0) * row);
    } else {
        uint32_t* next = (uint32_t*)realloc(t->pixels, bytes);
        if (!next) return 0;
        memcpy(next, pixels, bytes);
        t->pixels = next; t->w = w; t->h = h;
    }
    if (!t->gpu_dirty) {
        t->rows_partial = same;
        t->up_y0 = y0; t->up_y1 = y1;
    } else if (t->rows_partial && same) {
        if (y0 < t->up_y0) t->up_y0 = y0;
        if (y1 > t->up_y1) t->up_y1 = y1;
    } else {
        t->rows_partial = 0;
    }
    t->gpu_dirty = 1;
    t->version++;
    e->dirty = 1;
    return texture_id;
}

/* Queue a painted texture for upload on the next frame, whether or not any
 * layer draws it. Called from the JS thread under the app lock; the worker
 * drains the flags in gpu_draw. */
int layer_engine_texture_upload(LayerEngine* e, int texture_id) {
    LayerTexture* t = layer_texture_by_id(e, texture_id);
    if (!t || t->gl_surface_handle) return 0;
    if (!t->want_upload) { t->want_upload = 1; e->pending_uploads++; }
    e->dirty = 1;
    return 1;
}

int layer_engine_set_texture(LayerEngine* e, const char* owner,
                             const char* key, int texture_id) {
    LayerTexture* texture = layer_texture_by_id(e, texture_id);
    if (!texture) return 0;
    int slot = find_layer(e, owner ? owner : "", key ? key : "");
    if (slot < 0 || !texture) return 0;
    Layer* l = &e->layers[slot];
    if (l->content != texture) {
        release_texture(e, l->content);
        l->content = texture;
        texture->refs++;
    }
    SOA(e->model_fields, LAYER_FIELD_TEX_ID, slot) =
        SOA(e->present_fields, LAYER_FIELD_TEX_ID, slot) = (float)texture_id;
    e->dirty = 1;
    return 1;
}

int layer_engine_gl_create_buffer(LayerEngine* e, const char* owner,
                                  const float* values, size_t count) {
    if (!e || !values || !count || e->gl_buffer_count >= GL_RESOURCE_CAP) return 0;
    AppGLBuffer* b = &e->gl_buffers[e->gl_buffer_count];
    b->values = (float*)malloc(count * sizeof(float));
    if (!b->values) return 0;
    memcpy(b->values, values, count * sizeof(float));
    snprintf(b->owner, sizeof(b->owner), "%s", owner ? owner : "");
    b->count = count;
    b->gpu_dirty = 1;
    e->gl_dirty = e->dirty = 1;
    return ++e->gl_buffer_count;
}

int layer_engine_gl_update_buffer(LayerEngine* e, int id, const void* data, size_t count,
                                  int elem_size) {
    if (!e || id <= 0 || id > e->gl_buffer_count || !data || !count) return 0;
    AppGLBuffer* b = &e->gl_buffers[id - 1];
    size_t elem = b->indices ? sizeof(uint16_t) : sizeof(float);
    if ((size_t)elem_size != elem) return 0;
    void* copy = malloc(count * elem);
    if (!copy) return 0;
    memcpy(copy, data, count * elem);
    if (b->indices) { free(b->indices); b->indices = (uint16_t*)copy; }
    else { free(b->values); b->values = (float*)copy; }
    b->count = count;
    b->gpu_dirty = 1;
    e->gl_dirty = e->dirty = 1;
    return 1;
}

int layer_engine_gl_create_index_buffer(LayerEngine* e, const char* owner,
                                        const uint16_t* indices, size_t count) {
    if (!e || !indices || !count || e->gl_buffer_count >= GL_RESOURCE_CAP) return 0;
    AppGLBuffer* b = &e->gl_buffers[e->gl_buffer_count];
    b->indices = (uint16_t*)malloc(count * sizeof(uint16_t));
    if (!b->indices) return 0;
    memcpy(b->indices, indices, count * sizeof(uint16_t));
    snprintf(b->owner, sizeof(b->owner), "%s", owner ? owner : "");
    b->count = count;
    b->gpu_dirty = 1;
    e->gl_dirty = e->dirty = 1;
    return ++e->gl_buffer_count;
}

int layer_engine_gl_create_program(LayerEngine* e, const char* owner,
                                   const char* vertex_source,
                                   const char* fragment_source) {
    if (!e || !vertex_source || !fragment_source ||
        e->gl_program_count >= GL_RESOURCE_CAP) return 0;
    AppGLProgram* p = &e->gl_programs[e->gl_program_count];
    p->vertex_source = strdup(vertex_source);
    p->fragment_source = strdup(fragment_source);
    if (!p->vertex_source || !p->fragment_source) {
        free(p->vertex_source); free(p->fragment_source);
        memset(p, 0, sizeof(*p));
        return 0;
    }
    snprintf(p->owner, sizeof(p->owner), "%s", owner ? owner : "");
    p->gpu_dirty = 1;
    e->gl_dirty = e->dirty = 1;
    return ++e->gl_program_count;
}

int layer_engine_gl_create_surface(LayerEngine* e, const char* owner,
                                   int w, int h, int* texture_id) {
    return layer_engine_gl_create_surface_ex(e, owner, w, h, 0, texture_id);
}

int layer_engine_gl_create_surface_ex(LayerEngine* e, const char* owner,
                                      int w, int h, int depth, int* texture_id) {
    if (!e || w <= 0 || h <= 0 || e->gl_surface_count >= GL_RESOURCE_CAP ||
        e->texture_handle_count >= MAX_LAYERS) return 0;
    LayerTexture* t = (LayerTexture*)calloc(1, sizeof(*t));
    if (!t) return 0;
    t->w = w; t->h = h; t->refs = 1;
    t->serial = layer_texture_serial();
    texture_attach(e, t, 1);
    t->signature = 0xc0000000u | (uint32_t)t->handle;
    t->next = e->textures; e->textures = t;

    AppGLSurface* s = &e->gl_surfaces[e->gl_surface_count];
    snprintf(s->owner, sizeof(s->owner), "%s", owner ? owner : "");
    s->w = w; s->h = h; s->texture_handle = t->handle;
    s->depth = depth ? 1 : 0;
    int handle = ++e->gl_surface_count;
    t->gl_surface_handle = handle;
    if (texture_id) *texture_id = t->handle;
    e->gl_dirty = e->dirty = 1;
    return handle;
}

int layer_engine_gl_uniform(LayerEngine* e, const char* owner,
                            int program_id, const char* name) {
    if (!e || program_id <= 0 || program_id > e->gl_program_count ||
        !name || !*name || e->gl_uniform_count >= GL_RESOURCE_CAP) return 0;
    AppGLUniform* u = &e->gl_uniform_handles[e->gl_uniform_count];
    snprintf(u->owner, sizeof(u->owner), "%s", owner ? owner : "");
    snprintf(u->name, sizeof(u->name), "%s", name);
    u->program_handle = program_id;
    u->location = -1;
    return ++e->gl_uniform_count;
}

int layer_engine_gl_attrib(LayerEngine* e, const char* owner,
                           int program_id, const char* name) {
    int id = layer_engine_gl_uniform(e, owner, program_id, name);
    if (id) e->gl_uniform_handles[id - 1].attrib = 1;
    return id;
}

uint32_t* layer_engine_gl_command_words(LayerEngine* e, size_t* word_count) {
    if (word_count) *word_count = e ? (size_t)GL_COMMAND_CAP * 4 : 0;
    return e ? e->gl_commands : NULL;
}

float* layer_engine_gl_uniform_values(LayerEngine* e, size_t* float_count) {
    if (float_count) *float_count = e ? GL_UNIFORM_FLOAT_CAP : 0;
    return e ? e->gl_uniform_values : NULL;
}

uint32_t* layer_engine_gl_control(LayerEngine* e, size_t* word_count) {
    if (word_count) *word_count = e ? 8 : 0;
    return e ? e->gl_control_words : NULL;
}

int layer_engine_gl_commit(LayerEngine* e, uint32_t head) {
    if (!e) return 0;
    uint32_t pending = head - e->gl_command_tail;
    if (pending > GL_COMMAND_CAP) pending = GL_COMMAND_CAP;
    __atomic_store_n(&e->gl_control_words[1], head, __ATOMIC_RELEASE);
    e->gl_dirty = e->dirty = pending > 0 ? 1 : e->dirty;
    return (int)pending;
}

int layer_engine_card(LayerEngine* e, const char* owner, const char* key,
                      const LayerCardSpec* c, const LayerTarget* initial) {
    return card_impl(e, owner, key, c, initial, 0);
}

/* Descending, so popping from the tail of the free list yields ascending slots. */
static int compare_slot_desc(const void* a, const void* b) {
    int av = *(const int*)a, bv = *(const int*)b;
    return av < bv ? 1 : av > bv ? -1 : 0;
}

/* Renew liveness for a whole prefix without re-declaring its cards.
 *
 * Render liveness frees anything a full JS render did not declare, so a widget
 * with a 16K retained scene has to re-declare all of it on every repaint —
 * measured at 13ms just to find and update layers whose contents never
 * changed, which is a dropped frame during a page swipe. When the caller knows
 * the cards are unchanged, this stamps the current generation over the run
 * instead: one prefix compare per live layer, no hashing and no spec copy. */
int layer_engine_keep_prefix(LayerEngine* e, const char* owner,
                             const char* prefix) {
    if (!e || !owner || !prefix || !*prefix) return 0;
    size_t prefix_len = strlen(prefix);
    int kept = 0;
    for (int i = 0; i < e->count; i++) {
        Layer* l = &e->layers[e->active_slots[i]];
        if (strcmp(l->owner, owner) || strncmp(l->key, prefix, prefix_len))
            continue;
        l->seen_generation = e->generation;
        kept++;
    }
    return kept;
}

int layer_engine_card_grid(LayerEngine* e, const char* owner,
                           const char* key_prefix, const char* hit_prefix,
                           int count, int columns, float x, float y,
                           float cell_w, float cell_h,
                           const LayerCardSpec* card, const LayerTarget* initial) {
    if (!e || !owner || !key_prefix || !card || count < 0 || columns < 1) return 0;
    if (count > MAX_LAYERS) count = MAX_LAYERS;
    int made = 0;
    /* snprintf twice per layer plus a spec hash per layer dominated this loop:
     * 16,368 cards cost 26ms, which lands as a dropped frame when the grid is
     * declared during a page swipe. The suffix is an ascending integer and the
     * spec never changes, so write the digits directly and hash once. */
    uint32_t shared_hash = card_hash(card);
    /* Hand the run ascending slots. The free list is LIFO, so after a page's
     * worth of layers is discarded the next bulk declaration gets them back in
     * release order — a permutation that scatters the field across the SoA
     * arrays and denies callers the "one contiguous run" assumption that lets
     * them address particles by arithmetic instead of by key lookup. Sorting
     * the window we are about to consume costs ~1ms at 16K and pays for itself
     * in cache locality alone. */
    if (count > 64 && count <= e->free_count) {
        int* window = e->free_slots + (e->free_count - count);
        qsort(window, (size_t)count, sizeof(int), compare_slot_desc);
    }
    char key[KEY_LEN], hit[HIT_LEN];
    size_t key_len = strlen(key_prefix);
    if (key_len > KEY_LEN - 12) key_len = KEY_LEN - 12;
    memcpy(key, key_prefix, key_len);
    size_t hit_len = 0;
    if (hit_prefix) {
        hit_len = strlen(hit_prefix);
        if (hit_len > HIT_LEN - 12) hit_len = HIT_LEN - 12;
        memcpy(hit, hit_prefix, hit_len);
    }
    for (int i = 0; i < count; i++) {
        char digits[12];
        int n = 0, v = i;
        do { digits[n++] = (char)('0' + v % 10); v /= 10; } while (v);
        for (int d = 0; d < n; d++) {
            key[key_len + d] = digits[n - 1 - d];
            if (hit_prefix) hit[hit_len + d] = digits[n - 1 - d];
        }
        key[key_len + n] = 0;
        if (hit_prefix) hit[hit_len + n] = 0;
        LayerCardSpec c = *card;
        c.hit = hit_prefix ? hit : card->hit;
        LayerTarget at = initial ? *initial : (LayerTarget){0};
        at.cx = x + (i % columns + .5f) * cell_w;
        at.cy = y + (i / columns + .5f) * cell_h;
        at.mask |= LAYER_CX | LAYER_CY;
        c.z = card->z + i;
        if (!card_impl(e, owner, key, &c, &at, shared_hash)) break;
        made++;
    }
    return made;
}

void layer_engine_clear_owner(LayerEngine* e, const char* owner) {
    if (!e) return;
    for (int i = e->count - 1; i >= 0; i--) {
        int slot = e->active_slots[i];
        if (owner && strcmp(e->layers[slot].owner, owner)) continue;
        release_layer_slot(e, slot);
    }
    /* Keep base_valid when the last layer is removed outside a full render:
     * the next native-only frame must restore that background to erase it. */
    /* The swipe viewport is a scene-level operation, not a layer owned by one
     * widget. Any owner teardown can invalidate its live scene, so cancel it
     * unconditionally instead of letting a captured page leak into the next
     * screen while unrelated chrome layers keep e->count nonzero. */
    e->swipe_x = 0;
    e->swipe_sample_x = 0;
    e->swipe_velocity_x = 0;
    e->swipe_sample_ms = 0;
    e->swipe_has_sample = 0;
    e->swipe_anim.active = 0;
    e->swipe_dragging = 0;
    e->swipe_commit_pending = 0;
    e->swipe_native = 0;
    e->swipe_native_result = 0;
    e->swipe_native_pre = 0;
    e->swipe_native_dropped = 0;
    e->swipe_orphan_ms = 0;
    e->swipe_band_h = 0;
    e->swipe_base_ready = 0;
    e->swipe_transition_active = 0;
    e->swipe_snapshot_valid = 0;
    e->swipe_y = e->swipe_h = 0;
    e->swipe_cancel_repaint = 0;
    e->repaint_requested = 0;
    e->render_when_idle = 0;
    e->swipe_cleanup_on_render = 0;
    e->swipe_incoming_cached = 0;
    e->swipe_link_count = 0;
}

/* Drop a subset of one widget's retained nodes without disturbing a captured
 * page-swipe snapshot. A heavy outgoing scene can release its body textures
 * after reveal(), leaving capacity for the incoming page while the snapshot
 * continues to represent those pixels through settle or cancellation. */
int layer_engine_discard_prefix(LayerEngine* e, const char* owner,
                                const char* prefix) {
    if (!e || !owner || !prefix || !*prefix) return 0;
    size_t prefix_len = strlen(prefix);
    int removed = 0;
    for (int i = e->count - 1; i >= 0; i--) {
        int slot = e->active_slots[i];
        Layer* l = &e->layers[slot];
        if (strcmp(l->owner, owner) || strncmp(l->key, prefix, prefix_len)) continue;
        release_layer_slot(e, slot);
        removed++;
    }
    return removed;
}

int layer_engine_needs_frame(const LayerEngine* e) {
    return e && (e->dirty || any_active(e));
}

int layer_engine_wants_frames(const LayerEngine* e) {
    return e && (e->dirty || any_active(e) || e->gpu_base_pending || e->gpu_present_base_pending ||
                 e->gpu_capture_swipe_pending || e->gpu_delete_count > 0 || e->gl_dirty ||
                 e->gl_repeat_enabled || e->swipe_dragging || e->swipe_transition_active ||
                 e->swipe_native_pre || e->swipe_orphan_ms || e->swipe_commit_pending);
}

uint32_t layer_engine_base_version(const LayerEngine* e) {
    return e ? e->base_version : 0;
}

int ensure_base(LayerEngine* e) {
    if (!e || !e->fb || !e->fb->pixels || e->fb->w <= 0 || e->fb->h <= 0) return 0;
    if (e->base && e->base_w == e->fb->w && e->base_h == e->fb->h) return 1;
    free(e->base);
    free(e->front);
    e->front = NULL;
    e->front_valid = 0;
    e->base = (uint32_t*)malloc((size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
    e->base_w = e->fb->w; e->base_h = e->fb->h; e->base_valid = 0;
    return e->base != NULL;
}

void layer_engine_restore_base(LayerEngine* e) {
    if (!e || !ensure_base(e) || !e->base_valid) return;
    memcpy(e->fb->pixels, e->base, (size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
}

static int compare_sort_key(const void* a, const void* b) {
    uint64_t av = *(const uint64_t*)a, bv = *(const uint64_t*)b;
    return av < bv ? -1 : av > bv ? 1 : 0;
}

int layer_order(LayerEngine* e) {
    if (!e || !e->order || !e->sort_keys) return 0;
    if (!e->order_dirty) return e->count;
    for (int i = 0; i < e->count; i++) {
        int slot = e->active_slots[i];
        uint32_t z_order = (uint32_t)e->layers[slot].z ^ 0x80000000u;
        e->sort_keys[i] = ((uint64_t)z_order << 32) | (uint32_t)slot;
    }
    qsort(e->sort_keys, (size_t)e->count, sizeof(uint64_t), compare_sort_key);
    for (int i = 0; i < e->count; i++) e->order[i] = (int)e->sort_keys[i];
    e->order_dirty = 0;
    return e->count;
}

/* Sample the frames the layer compositor actually produces. A long idle gap
 * starts a fresh window instead of reporting the event-driven renderer as
 * near-zero FPS. Metric layers rebuild their tiny cached texture only when the
 * rounded value changes; JavaScript never polls and never drives this meter. */
/* Rolling 500ms window over the three counters. Runs every worker frame,
 * including the ones that decide there is nothing to draw. */
void sample_rates(LayerEngine* e, int64_t now_ms) {
    if (!e->rate_window_ms) { e->rate_window_ms = now_ms; return; }
    int64_t elapsed = now_ms - e->rate_window_ms;
    if (elapsed < 500) return;
    int present = (int)((float)e->present_frames * 1000.0f / (float)elapsed + .5f);
    int animate = (int)((float)e->animate_frames * 1000.0f / (float)elapsed + .5f);
    int update  = (int)((float)e->update_events  * 1000.0f / (float)elapsed + .5f);
    /* A meter that stops when the scene stops reads as "still 88 FPS" forever,
     * which is the opposite of what an idle page is doing. Refresh it exactly
     * once, on the transition to idle: repainting for every change would mean
     * recompositing a 16K scene twice a second to redraw a number, and P95
     * went to 345ms doing precisely that. */
    if ((present == 0 && e->present_label != 0) ||
        (update == 0 && e->update_label != 0)) e->dirty = 1;
    e->present_label = present;
    e->animate_label = animate;
    e->update_label = update;
    e->present_frames = e->animate_frames = e->update_events = 0;
    e->rate_window_ms = now_ms;
}

int sample_fps(LayerEngine* e, int64_t now_ms) {
    /* Two callers can land on one vsync -- a scene frame and an app GL frame
     * on its own thread (iOS) -- and the screen showed one frame. */
    if (e->fps_last_frame_ms && now_ms - e->fps_last_frame_ms < 4) return 0;
    int64_t interval = e->fps_last_frame_ms ? now_ms - e->fps_last_frame_ms : 0;
    if (interval > 500) {
        e->fps_window_start_ms = now_ms;
        e->fps_window_frames = 0;
        e->frame_sample_count = 0;
        interval = 0;
    }
    if (interval > 0 && e->frame_sample_count < MAX_FRAME_SAMPLES)
        e->frame_samples[e->frame_sample_count++] = (int)interval;
    e->fps_last_frame_ms = now_ms;
    if (!e->fps_window_start_ms) e->fps_window_start_ms = now_ms;
    e->fps_window_frames++;
    int64_t elapsed = now_ms - e->fps_window_start_ms;
    if (elapsed < 500) return 0;

    int ordered[MAX_FRAME_SAMPLES];
    int sample_count = e->frame_sample_count;
    /* These are actual intervals since fps_window_start_ms. The first window
     * begins without one, while every reset leaves the current frame as the
     * next window's boundary. Using frame count minus one therefore
     * under-reports all later windows. */
    e->fps = elapsed > 0 ? (float)sample_count * 1000.0f / (float)elapsed : 0.0f;
    if (sample_count > 0) {
        memcpy(ordered, e->frame_samples, (size_t)sample_count * sizeof(int));
        for (int i = 1; i < sample_count; i++) {
            int value = ordered[i], j = i - 1;
            while (j >= 0 && ordered[j] > value) {
                ordered[j + 1] = ordered[j];
                j--;
            }
            ordered[j + 1] = value;
        }
        int p95_i = (sample_count * 95 + 99) / 100 - 1;
        if (p95_i < 0) p95_i = 0;
        if (p95_i >= sample_count) p95_i = sample_count - 1;
        e->frame_p95_ms = (float)ordered[p95_i];
        e->frame_worst_ms = (float)ordered[sample_count - 1];
    }
    e->fps_window_start_ms = now_ms;
    e->fps_window_frames = 0;
    e->frame_sample_count = 0;
    int rounded = (int)floorf(e->fps + 0.5f);
    int p95_rounded = (int)floorf(e->frame_p95_ms + 0.5f);
    int worst_rounded = (int)floorf(e->frame_worst_ms + 0.5f);
    if (rounded == e->fps_label && p95_rounded == e->frame_p95_label &&
        worst_rounded == e->frame_worst_label && e->count == e->metric_count_label)
        return 0;
    e->fps_label = rounded;
    e->frame_p95_label = p95_rounded;
    e->frame_worst_label = worst_rounded;
    e->metric_count_label = e->count;

    int changed = 0;
    for (int i = 0; i < e->count; i++) {
        Layer* l = &e->layers[e->active_slots[i]];
        /* FPS means frames the panel got. The app's update rate is a separate
         * number and gets its own slot, because a page presenting at 90 off a
         * single commit and a page committing 90 times a second look identical
         * in one figure and are opposite claims. */
        if (l->metric == LAYER_METRIC_FPS)
            snprintf(l->label, sizeof(l->label), "%d FPS  %d UPD",
                     e->present_label ? e->present_label : rounded,
                     e->update_label);
        else if (l->metric == LAYER_METRIC_PERF)
            snprintf(l->label, sizeof(l->label), "%dL  %d FPS  %d UPD  P95 %dms",
                     e->count, e->present_label ? e->present_label : rounded,
                     e->update_label, p95_rounded);
        else continue;
        rebuild_texture(e, l);
        changed = 1;
    }
    return changed;
}

static int point_in_layer(const LayerEngine* e, const Layer* l, int x, int y) {
    int slot = (int)(l - e->layers);
    if (!l->hit[0] || SOA(e->present_fields, LAYER_FIELD_OPACITY, slot) <= .02f)
        return 0;
    if (!point_inside_clips(e, slot, x, y)) return 0;
    float lx, ly;
    if (!unproject_layer_point(e, slot, x, y, &lx, &ly)) return 0;
    return lx >= 0 && lx < l->w && ly >= 0 && ly < l->h;
}

/* Every tappable layer (a hit id, not see-through), back to front -- the order
 * they were drawn, so the last one at a point is what a tap lands on -- with
 * its id, route owner and screen box. Up to max; returns the count. A retained
 * tree's targets are layers, not zone-table entries: zone dumps and the iOS
 * accessibility tree read them from here. */
int layer_engine_hit_layers(LayerEngine* e, LayerHit* out, int max) {
    if (!e || !out || max <= 0) return 0;
    layer_engine_app_lock(e);
    int n = layer_order(e), count = 0;
    for (int k = 0; k < n && count < max; k++) {
        int slot = e->order[k];
        Layer* l = &e->layers[slot];
        if (!l->hit[0] || SOA(e->present_fields, LAYER_FIELD_OPACITY, slot) <= .02f) continue;
        float xs[4], ys[4];
        project_layer_point(e, slot, 0, 0, &xs[0], &ys[0]);
        project_layer_point(e, slot, (float)l->w, 0, &xs[1], &ys[1]);
        project_layer_point(e, slot, 0, (float)l->h, &xs[2], &ys[2]);
        project_layer_point(e, slot, (float)l->w, (float)l->h, &xs[3], &ys[3]);
        float x0 = xs[0], y0 = ys[0], x1 = xs[0], y1 = ys[0];
        for (int c = 1; c < 4; c++) {
            if (xs[c] < x0) x0 = xs[c];
            if (xs[c] > x1) x1 = xs[c];
            if (ys[c] < y0) y0 = ys[c];
            if (ys[c] > y1) y1 = ys[c];
        }
        LayerHit* h = &out[count++];
        snprintf(h->hit, sizeof(h->hit), "%s", l->hit);
        snprintf(h->owner, sizeof(h->owner), "%s", l->route_owner);
        h->x = (int)lrintf(x0); h->y = (int)lrintf(y0);
        h->w = (int)lrintf(x1) - h->x; h->h = (int)lrintf(y1) - h->y;
    }
    layer_engine_app_unlock(e);
    return count;
}

/* Debug: every layer whose hit id is `hit`, and why a tap at (x, y) does or
 * does not land on it: "owner|key opacity=.. clip=0/1 local=lx,ly size=wxh"
 * per line. Finds a zone that is there but unreachable (env.layers.debugHit). */
int layer_engine_debug_hit(LayerEngine* e, const char* hit, int x, int y, char* out, size_t n) {
    if (!e || !out || n == 0) return 0;
    out[0] = '\0';
    layer_engine_app_lock(e);
    int count = layer_order(e), found = 0;
    size_t len = 0;
    for (int i = count - 1; i >= 0 && len + 1 < n; i--) {
        int slot = e->order[i];
        Layer* l = &e->layers[slot];
        if (strcmp(l->hit, hit) != 0) continue;
        float lx = -1, ly = -1;
        int un = unproject_layer_point(e, slot, x, y, &lx, &ly);
        int w = snprintf(out + len, n - len, "%s|%s order=%d opacity=%.2f clip=%d local=%s%.0f,%.0f size=%.0fx%.0f\n",
                         l->owner, l->key, i, SOA(e->present_fields, LAYER_FIELD_OPACITY, slot),
                         point_inside_clips(e, slot, x, y), un ? "" : "(no)", lx, ly, (double)l->w, (double)l->h);
        if (w < 0) break;
        len += (size_t)w < n - len ? (size_t)w : n - len - 1;
        found++;
    }
    layer_engine_app_unlock(e);
    return found;
}

int layer_engine_hit_test(LayerEngine* e, int x, int y, char* hit, size_t hit_size,
                          char* owner, size_t owner_size) {
    if (!e) return 0;
    layer_engine_app_lock(e);
    int n = layer_order(e);
    for (int i = n - 1; i >= 0; i--) {
        Layer* l = &e->layers[e->order[i]];
        if (!point_in_layer(e, l, x, y)) continue;
        snprintf(hit, hit_size, "%s", l->hit);
        snprintf(owner, owner_size, "%s", l->route_owner);
        layer_engine_app_unlock(e);
        return 1;
    }
    layer_engine_app_unlock(e);
    return 0;
}

int layer_engine_present(LayerEngine* e, const char* owner, const char* key, LayerTarget* out) {
    if (!e || !out) return 0;
    int i = find_layer(e, owner ? owner : "", key ? key : "");
    if (i < 0) return 0;
    out->cx = SOA(e->present_fields, LAYER_FIELD_POS_X, i);
    out->cy = SOA(e->present_fields, LAYER_FIELD_POS_Y, i);
    float m0 = SOA(e->present_fields, LAYER_FIELD_MAT_0, i);
    float m1 = SOA(e->present_fields, LAYER_FIELD_MAT_1, i);
    out->scale = sqrtf(m0*m0 + m1*m1);
    out->rotation = atan2f(m1, m0) * 180.0f / (float)M_PI;
    out->opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY, i);
    out->mask = 31;
    return 1;
}

int layer_engine_count(const LayerEngine* e) { return e ? e->count : 0; }

float layer_engine_fps(const LayerEngine* e) { return e ? e->fps : 0.0f; }

float layer_engine_p95_ms(const LayerEngine* e) { return e ? e->frame_p95_ms : 0.0f; }

float layer_engine_worst_ms(const LayerEngine* e) { return e ? e->frame_worst_ms : 0.0f; }

int layer_engine_capacity(void) { return MAX_LAYERS; }

int layer_engine_draw_calls(const LayerEngine* e) { return e ? e->gpu_draw_calls : 0; }

int layer_engine_instance_batches(const LayerEngine* e) {
    return e ? e->gpu_instance_batches : 0;
}

int layer_engine_instances(const LayerEngine* e) { return e ? e->gpu_instances : 0; }
int layer_engine_present_fps(const LayerEngine* e) { return e ? e->present_label : 0; }
int layer_engine_animate_fps(const LayerEngine* e) { return e ? e->animate_label : 0; }
int layer_engine_update_hz(const LayerEngine* e) { return e ? e->update_label : 0; }

int layer_engine_gl_repeat(LayerEngine* e, int enable) {
    if (!e) return 0;
    e->gl_repeat_enabled = enable ? 1 : 0;
    if (!enable) { e->gl_repeat_count = 0; e->gl_time_origin_ms = 0; }
    return 1;
}

static void apply_swipe_header(LayerEngine* e, float progress) {
    if (!e || e->swipe_link_count <= 0) return;
    if (progress < 0) progress = 0;
    if (progress > 1) progress = 1;
    for (int i = 0; i < e->swipe_link_count; i++) {
        SwipeLink* link = &e->swipe_links[i];
        if (link->move_one) {
            int layer_i = find_layer(e, link->owner, link->to_key);
            if (layer_i < 0) continue;
            Layer* layer = &e->layers[layer_i];
            layer->anim[0].active = layer->anim[1].active = 0;
            layer->anim[2].active = layer->anim[4].active = 0;
            layer->present[0] = link->from_cx +
                                (link->to_cx - link->from_cx) * progress;
            layer->present[1] = link->from_cy +
                                (link->to_cy - link->from_cy) * progress;
            layer->present[2] = link->from_scale +
                                (link->to_scale - link->from_scale) * progress;
            layer->present[4] = link->from_opacity +
                                (link->to_opacity - link->from_opacity) * progress;
            sync_legacy_fields(e, layer_i);
            continue;
        }
        int from_i = find_layer(e, link->owner, link->from_key);
        int to_i = find_layer(e, link->owner, link->to_key);
        if (from_i < 0 || to_i < 0) continue;
        Layer* from = &e->layers[from_i];
        Layer* to = &e->layers[to_i];
        from->anim[1].active = from->anim[4].active = 0;
        to->anim[1].active = to->anim[4].active = 0;
        from->present[1] = link->from_cy - link->lift * link->direction * progress;
        from->present[4] = 1.0f - progress;
        to->present[1] = link->to_cy + link->lift * link->direction * (1.0f - progress);
        to->present[4] = progress;
        sync_legacy_fields(e, from_i);
        sync_legacy_fields(e, to_i);
    }
    e->dirty = 1;
}

static void apply_swipe_header_at_x(LayerEngine* e) {
    float w = e && e->fb ? (float)e->fb->w : 0.0f;
    apply_swipe_header(e, w > 0 ? fabsf(e->swipe_x) / w : 0.0f);
}

/* "C currently owns pixels a JS repaint would fight." Only the page-transition
 * states count: a card easing toward its target is the engine's normal
 * condition and JS may repaint straight over it. */
static int settling_now(const LayerEngine* e) {
    return e && (e->swipe_dragging || e->swipe_anim.active ||
                 e->swipe_commit_pending || e->swipe_transition_active);
}

int layer_engine_settling(const LayerEngine* e) { return settling_now(e); }

void layer_engine_count_frame(LayerEngine* e, int64_t now_ms) {
    if (e && sample_fps(e, now_ms)) e->dirty = 1;
}

/* Ask for one JS render at the moment the transition ends. The engine cannot be
 * wrong about its own transition, which is why this replaces a widget polling
 * on a guessed timer with a bounded retry count. */
void layer_engine_render_when_idle(LayerEngine* e) {
    if (!e) return;
    if (!settling_now(e)) { e->repaint_requested = 1; return; }
    e->render_when_idle = 1;
}

static void advance_swipe_inner(LayerEngine* e, int64_t now_ms);

/* ---- Native tracking: the finger moves the page, not JS ------------------
 * The host's input thread posts every touch here and never waits: a small
 * lock of its own, never the engine's. The frame clock (Android's GL thread,
 * iOS's display link, a CPU host's tick) reads it under the engine lock. */
typedef struct {
    int gesture;                /* bumped by every DOWN */
    int down_x, down_y, x, y;
    int up;                     /* 0 down, 1 lifted, 2 cancelled */
    int64_t down_ms, ms;
} TouchBox;
static TouchBox g_touch;
static pthread_mutex_t g_touch_mutex = PTHREAD_MUTEX_INITIALIZER;
/* The newest gesture whose UP (or cancel) JS's input pass has finished. */
static int g_touch_handled;
static void (*g_touch_kick)(void*);
static void* g_touch_kick_arg;

void layer_touch_set_kick(void (*kick)(void* arg), void* arg) {
    pthread_mutex_lock(&g_touch_mutex);
    /* (NULL, arg) clears only arg's own hook: a replaced engine's thread
     * exits after the new one registered, and must not unhook it. */
    if (kick || !arg || arg == g_touch_kick_arg) {
        g_touch_kick = kick;
        g_touch_kick_arg = kick ? arg : NULL;
    }
    pthread_mutex_unlock(&g_touch_mutex);
}

int layer_touch_post(int phase, int x, int y, int64_t ms) {
    pthread_mutex_lock(&g_touch_mutex);
    if (phase == 0) {
        g_touch.gesture++;
        g_touch.down_x = x; g_touch.down_y = y;
        g_touch.down_ms = ms;
        g_touch.up = 0;
    }
    /* Nothing after a cancel counts: a pinch's fingers lifting later. */
    if (phase == 0 || !g_touch.up) {
        if (phase <= 2) { g_touch.x = x; g_touch.y = y; g_touch.ms = ms; }
        if (phase == 2) g_touch.up = 1;
        else if (phase == 3) g_touch.up = 2;
    }
    if (g_touch_kick) g_touch_kick(g_touch_kick_arg);
    int gesture = g_touch.gesture;
    pthread_mutex_unlock(&g_touch_mutex);
    return gesture;
}

void layer_touch_handled(int gesture) {
    pthread_mutex_lock(&g_touch_mutex);
    if (gesture - g_touch_handled > 0) g_touch_handled = gesture;
    pthread_mutex_unlock(&g_touch_mutex);
}

static int touch_handled(int gesture) {
    pthread_mutex_lock(&g_touch_mutex);
    int done = g_touch_handled - gesture >= 0;
    pthread_mutex_unlock(&g_touch_mutex);
    return done;
}

static TouchBox touch_snapshot(void) {
    pthread_mutex_lock(&g_touch_mutex);
    TouchBox t = g_touch;
    pthread_mutex_unlock(&g_touch_mutex);
    return t;
}

/* Move the armed page to the finger's latest sample; on its UP, settle. */
static void swipe_native_step(LayerEngine* e, int64_t now_ms) {
    if (!e->swipe_native) return;
    TouchBox t = touch_snapshot();
    int lost = t.gesture != e->swipe_native_gesture || !e->swipe_dragging;
    float dx = (float)(t.x - t.down_x), dy = (float)(t.y - t.down_y);
    if (!lost && t.ms != e->swipe_native_ms) {
        e->swipe_native_ms = t.ms;
        /* The page trails the finger by the slop; the release below still
         * judges the finger's own travel. */
        float slop = (float)e->swipe_native_slop;
        float px = dx > slop ? dx - slop : dx < -slop ? dx + slop : 0.0f;
        layer_engine_swipe(e, px, e->swipe_y, e->swipe_h, t.ms, px, t.ms);
    }
    if (!lost && !t.up) return;
    e->swipe_native = 0;
    int dir = e->swipe_native_dir;
    int same = dir > 0 ? dx < 0 : dx > 0;
    int far = fabsf(dx) >= (float)e->swipe_native_far;
    /* The kernel's swipe (lib/_runtime.js swipeMin 70, flingMs 300), or the
     * finger still moving that way when it lifted. */
    int quick = t.ms - t.down_ms < 300 && fabsf(dx) >= 70.0f && fabsf(dx) > fabsf(dy);
    int flung = dir > 0 ? e->swipe_velocity_x < -0.5f : e->swipe_velocity_x > 0.5f;
    int commit = !lost && t.up == 1 && same && (far || quick || flung);
    if (e->swipe_native_pre) {
        /* Started by swipe_native_start and lifted before JS armed it: there
         * is no neighbour to settle onto yet. A release that pages leaves the
         * page where the finger let go for JS to reveal and settle (its
         * queued events still hold this drag); one that does not settles back
         * now, and JS's late samples of it are ignored. */
        e->swipe_native = 0;
        e->swipe_native_pre = 0;
        if (commit) {
            e->swipe_velocity_x = 0;
            e->swipe_orphan_ms = now_ms > 0 ? now_ms : 1;
        } else {
            layer_engine_swipe_end(e, 0, now_ms);
            e->swipe_native_dropped = 1;
        }
        return;
    }
    /* A settle that commits needs the reveal's snapshot; this may be the GL
     * thread, which cannot wait for a new one. */
    if (commit && !e->swipe_snapshot_valid) commit = 0;
    e->swipe_native_result = commit ? 2 : 1;
    layer_engine_swipe_end(e, commit ? dir : 0, now_ms);
}

int layer_engine_swipe_arm(LayerEngine* e, int direction, int start_x, int start_y, int far_px) {
    if (!e || !direction || !e->swipe_dragging || layer_ink(e)) return 0;
    TouchBox t = touch_snapshot();
    /* Only the finger this drag started with, while it is still down; a JS
     * thread that got here after the UP keeps the release itself. */
    if (!t.gesture || t.up || abs(t.down_x - start_x) > 4 || abs(t.down_y - start_y) > 4)
        return 0;
    e->swipe_native_joined = e->swipe_native && e->swipe_native_pre &&
                             e->swipe_native_gesture == t.gesture;
    if (!e->swipe_native_joined) e->swipe_native_slop = 0;
    e->swipe_native = 1;
    e->swipe_native_gesture = t.gesture;
    e->swipe_native_dir = direction < 0 ? -1 : 1;
    e->swipe_native_far = far_px > 0 ? far_px : 72;
    e->swipe_native_result = 0;
    e->swipe_native_ms = 0;
    e->swipe_native_pre = 0;
    e->swipe_native_dropped = 0;
    e->swipe_orphan_ms = 0;
    e->dirty = 1;
    return 1;
}

/* JS's own swipe() samples are stale while the engine tracks the finger, and
 * after a native settle the same finger's queued moves must not start a new
 * drag before JS has read the result. */
int layer_engine_swipe_tracking(LayerEngine* e) {
    if (!e) return 0;
    if (e->swipe_native) return 1;
    if (touch_snapshot().gesture != e->swipe_native_gesture) return 0;
    return e->swipe_native_result || e->swipe_orphan_ms || e->swipe_native_dropped;
}

void layer_engine_swipe_needs_scene(LayerEngine* e, int on) {
    if (e) e->swipe_needs_scene = on != 0;
}

void layer_engine_swipe_slop(LayerEngine* e, int slop_px) {
    if (!e || !e->swipe_native || e->swipe_native_joined) return;
    e->swipe_native_slop = slop_px > 0 ? slop_px : 0;
}

void layer_engine_swipe_band(LayerEngine* e, int y, int h, int dirs, int far_px) {
    if (!e || !e->fb) return;
    if (y < 0) { h += y; y = 0; }
    if (y + h > e->fb->h) h = e->fb->h - y;
    e->swipe_band_y = y;
    e->swipe_band_h = h > 0 ? h : 0;
    e->swipe_band_dirs = dirs;
    e->swipe_band_far = far_px > 0 ? far_px : 72;
    e->swipe_band_generation = e->generation;
}

/* BERRRY_SWIPE_TRACE: why the frame clock did not start a band drag, once
 * per gesture and reason (layer_engine_set_trace; NULL = off). */
static void (*g_swipe_trace)(const char* msg);
void layer_engine_set_trace(void (*trace)(const char* msg)) { g_swipe_trace = trace; }
static void swipe_band_lapse_trace(LayerEngine* e) {
    if (!g_swipe_trace) return;
    char buf[96];
    snprintf(buf, sizeof buf, "band.lapse gen=%d declared=%d", e->generation, e->swipe_band_generation);
    g_swipe_trace(buf);
}
static void swipe_start_trace(LayerEngine* e, int gesture, const char* why, float dx) {
    static int last_gesture;
    static const char* last_why;
    if (!g_swipe_trace || (gesture == last_gesture && why == last_why)) return;
    last_gesture = gesture;
    last_why = why;
    char buf[160];
    snprintf(buf, sizeof buf, "band.start g=%d %s dx=%.0f band=%d+%d dirs=%d", gesture, why, dx,
             e->swipe_band_y, e->swipe_band_h, e->swipe_band_dirs);
    g_swipe_trace(buf);
}

/* A finger that landed in the declared band and moves sideways past the same
 * slop as pageSwipeInput starts the drag here, on the frame clock: a JS
 * thread busy in a render or a long batch no longer holds the page still
 * until it gets to the event. JS joins it with swipeReveal + swipeArm. */
static void swipe_native_start(LayerEngine* e) {
    TouchBox t = touch_snapshot();
    if (!t.gesture || t.up || t.gesture == e->swipe_band_seen) return;
    float tdx = (float)(t.x - t.down_x);
    if (!e->swipe_band_h || e->swipe_native || e->swipe_dragging || e->swipe_anim.active ||
        e->swipe_commit_pending || e->swipe_transition_active || layer_ink(e)) {
        swipe_start_trace(e, t.gesture,
                          !e->swipe_band_h ? "no-band" : e->swipe_native ? "native" :
                          e->swipe_dragging ? "dragging" : e->swipe_anim.active ? "anim" :
                          e->swipe_commit_pending ? "commit-pending" :
                          e->swipe_transition_active ? "transition" : "ink", tdx);
        return;
    }
    /* Mid-render the framebuffer is half drawn: only a clock that slides its
     * own copy of the presented frame (GL's base texture) may start then. */
    if (e->in_render && !e->gpu_ready) { swipe_start_trace(e, t.gesture, "in-render", tdx); return; }
    if (t.down_y < e->swipe_band_y || t.down_y >= e->swipe_band_y + e->swipe_band_h) {
        e->swipe_band_seen = t.gesture;
        swipe_start_trace(e, t.gesture, "outside-band", tdx);
        return;
    }
    float dx = (float)(t.x - t.down_x), dy = (float)(t.y - t.down_y);
    if (!(fabsf(dx) > 10.0f && fabsf(dx) > fabsf(dy) * 1.15f)) return;
    e->swipe_band_seen = t.gesture;
    int dir = dx < 0 ? 1 : -1;
    if (!(e->swipe_band_dirs & (dir > 0 ? 1 : 2))) { swipe_start_trace(e, t.gesture, "no-dir", dx); return; }
    /* The clocks step a swipe only over a kept base (layer_engine_advance,
     * the CPU composite), and a layer-free page drops it at end_render. Out
     * of a render the framebuffer is that finished page: keep it. GL slides
     * its own base texture. */
    if (!e->gpu_ready && !e->base_valid) {
        if (!ensure_base(e)) { swipe_start_trace(e, t.gesture, "no-base", dx); return; }
        memcpy(e->base, e->fb->pixels, (size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
        e->base_valid = 1;
        e->base_version++;
    }
    /* The page starts from rest and trails the finger by the travel it took
     * to get here (swipe_native_step), as a JS-started drag does: placed at
     * dx it jumped that far on its first frame. */
    if (!layer_engine_swipe(e, 0, e->swipe_band_y, e->swipe_band_h, t.ms, 0, t.ms)) {
        swipe_start_trace(e, t.gesture, "swipe-refused", dx);
        return;
    }
    /* A page whose cards cannot ride a bare slide (no reveal has baked them
     * yet) would need a software frame per vsync from the JS thread, which
     * on iOS left the page frozen for the whole drag. Leave it to JS. */
    if (e->swipe_needs_scene && layer_engine_scene(e, NULL, 0) < 0) {
        e->swipe_dragging = 0;
        e->swipe_has_sample = 0;
        e->swipe_x = 0;
        e->dirty = 1;
        swipe_start_trace(e, t.gesture, "scene-inexpressible", dx);
        return;
    }
    swipe_start_trace(e, t.gesture, "started", dx);
    e->swipe_native = 1;
    e->swipe_native_pre = 1;
    e->swipe_native_slop = (int)fabsf(dx);
    e->swipe_native_dropped = 0;
    e->swipe_orphan_ms = 0;
    e->swipe_native_gesture = t.gesture;
    e->swipe_native_dir = dir;
    e->swipe_native_far = e->swipe_band_far;
    e->swipe_native_result = 0;
    e->swipe_native_ms = t.ms;
}

int layer_engine_swipe_poll(LayerEngine* e, int64_t now_ms) {
    if (!e) return 0;
    /* A page left by the finger for JS: held while JS is still busy getting
     * to the drag (it reveals and settles it when it does), put back once
     * JS's input pass has finished that finger's UP without taking it (a
     * widget that declined the drag), or after 10 s (a hung JS thread).
     * Dropped like a short release, so samples still queued are ignored. */
    if (e->swipe_orphan_ms && !e->swipe_commit_pending && !e->swipe_transition_active &&
        (touch_handled(e->swipe_native_gesture) || now_ms - e->swipe_orphan_ms > 10000)) {
        layer_engine_swipe_end(e, 0, now_ms);
        e->swipe_native_dropped = 1;
    }
    swipe_native_start(e);
    return e->swipe_dragging;
}

int layer_engine_swipe_result(LayerEngine* e, int64_t now_ms) {
    if (!e) return 0;
    /* JS reached the release before the frame clock did: settle now, from the
     * same mailbox the host posted the UP to before it queued it for JS. */
    swipe_native_step(e, now_ms);
    if (e->swipe_native) {
        e->swipe_native = 0;
        e->swipe_native_result = 1;
        layer_engine_swipe_end(e, 0, now_ms);
    }
    int result = e->swipe_native_result;
    e->swipe_native_result = 0;
    return result;
}

/* ---- View tracker: two fingers move a declared layer group, not JS -------
 * The pinch mailbox is the touch mailbox's twin: the host's input thread
 * posts every pinch sample (the same midpoint and scale it queues for JS)
 * under its own small lock and never waits on the engine. The frame clock
 * claims a pinch that began in the declared rect and, every frame until the
 * fingers lift, puts each target where the latest sample says: a pinch of k
 * about the midpoint f maps a point p (parent space) to f + (p - f_ref) * k /
 * k_ref. JS keeps getting the pinch events for its redraw decisions and its
 * final state; it no longer sets a transform per event. */
typedef struct {
    int gesture;                /* bumped by every began */
    int phase;                  /* the latest: 0 began, 1 move, 2 end, 3 cancel */
    int x0, y0, x, y;
    float scale;
    int seq;                    /* bumped by every sample */
    int64_t ms;
    int64_t post_gap;           /* the longest the input side went quiet */
} PinchBox;
static PinchBox g_pinch;
static pthread_mutex_t g_pinch_mutex = PTHREAD_MUTEX_INITIALIZER;

void layer_pinch_post(int phase, int x, int y, float scale, int64_t ms) {
    pthread_mutex_lock(&g_pinch_mutex);
    if (phase == 0) {
        g_pinch.gesture++;
        g_pinch.x0 = x; g_pinch.y0 = y;
    }
    /* Nothing after the end counts (a lifted pinch's leftover finger). */
    if (phase == 0 || g_pinch.phase < 2) {
        if (phase == 0) g_pinch.post_gap = 0;
        else if (ms - g_pinch.ms > g_pinch.post_gap) g_pinch.post_gap = ms - g_pinch.ms;
        g_pinch.phase = phase;
        g_pinch.x = x; g_pinch.y = y;
        g_pinch.scale = scale > 0 ? scale : 1;
        g_pinch.ms = ms;
        g_pinch.seq++;
    }
    pthread_mutex_unlock(&g_pinch_mutex);
    /* The parked frame clock must run to see it (touch_kick). */
    pthread_mutex_lock(&g_touch_mutex);
    if (g_touch_kick) g_touch_kick(g_touch_kick_arg);
    pthread_mutex_unlock(&g_touch_mutex);
}

static PinchBox pinch_snapshot(void) {
    pthread_mutex_lock(&g_pinch_mutex);
    PinchBox p = g_pinch;
    pthread_mutex_unlock(&g_pinch_mutex);
    return p;
}

void layer_engine_set_view_track(LayerEngine* e, int on) {
    if (e) e->view_ok = on != 0;
}

int layer_engine_view_supported(const LayerEngine* e) {
    return e && e->view_ok && !layer_ink(e);
}

/* Write a tracked pose the way to() with no duration does. */
static void view_put(LayerEngine* e, int slot, float cx, float cy, float scale, int with_scale) {
    Layer* l = &e->layers[slot];
    float v[3] = { cx, cy, scale };
    int changed = 0;
    for (int f = 0; f < (with_scale ? 3 : 2); f++) {
        if (l->present[f] == v[f] && l->model[f] == v[f] && !l->anim[f].active) continue;
        clear_soa_owner(l, f);
        l->moved_mask |= (uint8_t)(1u << f);
        l->model[f] = l->present[f] = v[f];
        l->anim[f].active = 0;
        changed = 1;
    }
    if (changed) {
        sync_legacy_fields(e, slot);
        e->dirty = 1;
    }
}

/* Find the target's layer; a layer seen for the first time (or remade)
 * starts from the pose it has: JS made it for the current reference. */
static int view_resolve(LayerEngine* e, ViewTarget* t) {
    int slot = find_layer(e, e->view_owner, t->key);
    if (slot != t->slot) { t->slot = slot; t->has_base = 0; }
    if (slot < 0) return 0;
    if (!t->has_base) {
        Layer* l = &e->layers[slot];
        t->base[0] = l->model[0]; t->base[1] = l->model[1]; t->base[2] = l->model[2];
        t->has_base = 1;
    }
    return 1;
}

/* The pose of t with the fingers at (fx, fy) and scale q relative to the
 * reference state. */
static void view_pose(const LayerEngine* e, const ViewTarget* t, float fx, float fy,
                      float q, float out[3]) {
    float px = t->base[0] + t->dx, py = t->base[1] + t->dy;
    out[0] = fx + (px - e->view_rfx) * q - t->dx;
    out[1] = fy + (py - e->view_rfy) * q - t->dy;
    out[2] = t->mode == 1 ? t->base[2] * q : t->base[2];
}

static void view_apply(LayerEngine* e, ViewTarget* t) {
    if (!view_resolve(e, t)) return;
    float pose[3];
    view_pose(e, t, e->view_fx, e->view_fy, e->view_k / e->view_rk, pose);
    view_put(e, t->slot, pose[0], pose[1], pose[2], t->mode == 1);
}

static ViewTarget* view_target_for(LayerEngine* e, int slot) {
    const Layer* l = &e->layers[slot];
    if (strcmp(l->owner, e->view_owner)) return NULL;
    for (int i = 0; i < e->view_count; i++)
        if (!strcmp(e->view_targets[i].key, l->key)) return &e->view_targets[i];
    return NULL;
}

int layer_engine_view_declare(LayerEngine* e, const char* owner, int x, int y, int w, int h,
                              float ox, float oy, const char* const* keys, const int* modes,
                              const float* offs, int n) {
    if (!e) return 0;
    if (n <= 0 || !owner || !keys || !layer_engine_view_supported(e)) {
        if (!e->view_active) e->view_count = 0;
        return 0;
    }
    /* An active pinch keeps its own frame of reference: the same owner and
     * origin, or its targets stay as they are until it ends. */
    if (e->view_active && (strcmp(owner, e->view_owner) ||
                           fabsf(ox - e->view_ox) > .5f || fabsf(oy - e->view_oy) > .5f)) {
        e->view_generation = e->generation;
        return 1;
    }
    ViewTarget* next = (ViewTarget*)calloc((size_t)n, sizeof(ViewTarget));
    if (!next) return 0;
    for (int i = 0; i < n; i++) {
        ViewTarget* t = &next[i];
        snprintf(t->key, sizeof(t->key), "%s", keys[i] ? keys[i] : "");
        t->mode = modes && modes[i] == 2 ? 2 : 1;
        t->dx = offs && t->mode == 2 ? offs[2 * i] : 0;
        t->dy = offs && t->mode == 2 ? offs[2 * i + 1] : 0;
        t->slot = -1;
        if (!e->view_active) continue;
        /* Mid-pinch: a target it already moves keeps its base. */
        for (int j = 0; j < e->view_count; j++) {
            ViewTarget* o = &e->view_targets[j];
            if (strcmp(o->key, t->key)) continue;
            t->slot = o->slot; t->has_base = o->has_base;
            memcpy(t->base, o->base, sizeof(t->base));
            break;
        }
    }
    free(e->view_targets);
    e->view_targets = next;
    e->view_count = e->view_cap = n;
    snprintf(e->view_owner, sizeof(e->view_owner), "%s", owner);
    e->view_rect[0] = x; e->view_rect[1] = y; e->view_rect[2] = w; e->view_rect[3] = h;
    e->view_ox = ox; e->view_oy = oy;
    e->view_generation = e->generation;
    return 1;
}

static void view_end(LayerEngine* e, int phase, int64_t now_ms) {
    e->view_active = 0;
    e->view_phase = phase;
    /* max gap: between frames that applied a new sample; frame gap: between
     * any two frames of the clock; input gap: between two samples posted. */
    LOGI("view track: %d frames %d samples in %lld ms, max gap %lld ms, "
         "frame gap %lld ms, input gap %lld ms, k=%.3f%s",
         e->view_frames, e->view_samples, (long long)(now_ms - e->view_start_ms),
         (long long)e->view_max_gap_ms, (long long)e->view_max_poll_gap_ms,
         (long long)pinch_snapshot().post_gap, e->view_k,
         phase == 3 ? " (cancelled)" : "");
}

int layer_engine_view_poll(LayerEngine* e, int64_t now_ms) {
    if (!e) return 0;
    PinchBox p = pinch_snapshot();
    if (!e->view_active) {
        if (!p.gesture || p.gesture == e->view_seen) return 0;
        /* Only at first sight: a pinch JS has been moving itself is not
         * taken over halfway. */
        e->view_seen = p.gesture;
        if (!e->view_count || !layer_engine_view_supported(e) || p.phase >= 2) return 0;
        const int* r = e->view_rect;
        if (p.x0 < r[0] || p.x0 >= r[0] + r[2] || p.y0 < r[1] || p.y0 >= r[1] + r[3]) return 0;
        e->view_active = 1;
        e->view_claimed = e->view_gesture = p.gesture;
        e->view_rfx = (float)p.x0 - e->view_ox;
        e->view_rfy = (float)p.y0 - e->view_oy;
        e->view_rk = 1;
        e->view_fx = e->view_rfx; e->view_fy = e->view_rfy; e->view_k = 1;
        e->view_seq = p.seq - 1;
        e->view_frames = e->view_samples = 0;
        e->view_start_ms = e->view_last_ms = now_ms;
        e->view_max_gap_ms = 0;
        e->view_poll_ms = now_ms;
        e->view_max_poll_gap_ms = 0;
        e->view_phase = 0;
        for (int i = 0; i < e->view_count; i++) {
            e->view_targets[i].slot = -1;
            e->view_targets[i].has_base = 0;
        }
    }
    if (now_ms - e->view_poll_ms > e->view_max_poll_gap_ms)
        e->view_max_poll_gap_ms = now_ms - e->view_poll_ms;
    e->view_poll_ms = now_ms;
    if (p.gesture != e->view_gesture) {
        /* Another pinch began before this one's end reached us. */
        view_end(e, 2, now_ms);
        return 0;
    }
    if (p.seq != e->view_seq) {
        e->view_seq = p.seq;
        e->view_fx = (float)p.x - e->view_ox;
        e->view_fy = (float)p.y - e->view_oy;
        e->view_k = p.scale;
        e->view_samples++;
        if (e->view_samples > 1 && now_ms - e->view_last_ms > e->view_max_gap_ms)
            e->view_max_gap_ms = now_ms - e->view_last_ms;
        e->view_last_ms = now_ms;
        e->view_frames++;
    }
    /* Every frame, not only on a new sample: a to() or a layer JS just made
     * goes back where the pinch has it. */
    for (int i = 0; i < e->view_count; i++) view_apply(e, &e->view_targets[i]);
    if (p.phase >= 2) view_end(e, p.phase, now_ms);
    return e->view_active;
}

int layer_engine_view_rebase(LayerEngine* e, float fx, float fy, float k) {
    if (!e || !e->view_active || !(k > 0)) return 0;
    fx -= e->view_ox; fy -= e->view_oy;
    float q = k / e->view_rk;
    for (int i = 0; i < e->view_count; i++) {
        ViewTarget* t = &e->view_targets[i];
        if (!t->has_base) continue;
        /* Its pose at the new reference state, under the old one. */
        float pose[3];
        view_pose(e, t, fx, fy, q, pose);
        memcpy(t->base, pose, sizeof(pose));
    }
    e->view_rfx = fx; e->view_rfy = fy; e->view_rk = k;
    return 1;
}

int layer_engine_view_state(LayerEngine* e, int64_t now_ms, LayerViewState* out) {
    if (!e || !out) return 0;
    layer_engine_view_poll(e, now_ms);
    memset(out, 0, sizeof(*out));
    if (!e->view_claimed) return 0;
    out->gesture = e->view_claimed;
    out->active = e->view_active;
    out->cancelled = !e->view_active && e->view_phase == 3;
    out->k = e->view_k;
    out->x = e->view_fx + e->view_ox; out->y = e->view_fy + e->view_oy;
    out->x0 = e->view_rfx + e->view_ox; out->y0 = e->view_rfy + e->view_oy;
    out->frames = e->view_frames; out->samples = e->view_samples;
    out->max_gap_ms = (int)e->view_max_gap_ms;
    out->ms = (int)(e->view_last_ms - e->view_start_ms);
    return 1;
}

void advance_swipe(LayerEngine* e, int64_t now_ms) {
    advance_swipe_inner(e, now_ms);
    if (e->render_when_idle && !settling_now(e)) {
        e->render_when_idle = 0;
        e->repaint_requested = 1;
    }
}

static void advance_swipe_inner(LayerEngine* e, int64_t now_ms) {
    swipe_native_step(e, now_ms);
    if (e->swipe_dragging && layer_ink(e)) {
        /* E-ink can't show a page following the finger: every intermediate
         * position is a smeared refresh. The page stays put and snaps on
         * release. */
        e->swipe_x = 0;
        apply_swipe_header_at_x(e);
        return;
    }
    if (e->swipe_dragging && e->swipe_has_sample) {
        /* Input callbacks and display frames are independent clocks. Project
         * the latest timestamped sample to the frame being drawn instead of
         * holding one raw coordinate until the next callback. Four ms covers
         * part of the upcoming scanout; the 12ms/6%-screen bounds prevent a
         * delayed callback or noisy velocity from running away from the finger. */
        int64_t age_ms = now_ms - e->swipe_sample_ms;
        float lead_ms = 0.0f;
        if (age_ms >= 0 && age_ms <= 40) {
            lead_ms = (float)age_ms + 4.0f;
            if (lead_ms > 12.0f) lead_ms = 12.0f;
        }
        float prediction = e->swipe_velocity_x * lead_ms;
        float max_prediction = e->fb ? e->fb->w * 0.06f : 0.0f;
        if (prediction < -max_prediction) prediction = -max_prediction;
        if (prediction > max_prediction) prediction = max_prediction;
        float x = e->swipe_sample_x + prediction;
        float limit = e->fb ? (float)e->fb->w : 0.0f;
        if (x < -limit) x = -limit;
        if (x > limit) x = limit;
        e->swipe_x = x;
        apply_swipe_header_at_x(e);
        return;
    }
    if (!e->swipe_anim.active) return;
    /* A settle must not run before the incoming page has been rendered, or
     * the transition it ends has not started yet: on INK it would land at
     * once, on VSYNC it would slide toward a blank neighbor and arrive late.
     * Keep the page where the finger left it and start the clock then. */
    if (e->swipe_commit_pending) {
        e->swipe_anim.start_ms = now_ms;
        return;
    }
    float t = e->swipe_anim.duration_ms > 0
            ? (float)(now_ms - e->swipe_anim.start_ms) / e->swipe_anim.duration_ms : 1.0f;
    if (t >= 1.0f) {
        e->swipe_x = e->swipe_anim.to;
        apply_swipe_header_at_x(e);
        e->swipe_link_count = 0;
        e->swipe_anim.active = 0;
        if (e->swipe_transition_active && !e->swipe_cancel_repaint &&
            e->swipe_incoming_cached) {
            /* Hold the settled pair until a render has drawn the new page. */
            e->swipe_incoming_cached = 0;
            e->repaint_requested = 1;
            e->swipe_cleanup_on_render = 1;
            return;
        }
        if (e->swipe_transition_active && !e->swipe_cancel_repaint) {
            e->swipe_transition_active = 0;
            e->swipe_snapshot_valid = 0;
            e->swipe_x = 0;
        }
        if (e->swipe_cancel_repaint) {
            e->swipe_cancel_repaint = 0;
            e->repaint_requested = 1;
            e->swipe_cleanup_on_render = 1;
        }
        return;
    }
    e->swipe_x = e->swipe_anim.from +
        (e->swipe_anim.to - e->swipe_anim.from) * eased(t, e->swipe_anim.ease);
    apply_swipe_header_at_x(e);
}

int layer_engine_swipe(LayerEngine* e, float dx, int y, int h,
                       int64_t sample_ms, float prev_dx, int64_t prev_ms) {
    if (!e || (e->swipe_transition_active && !e->swipe_dragging))
        return 0;
    float limit = e->fb ? (float)e->fb->w : 0;
    if (dx < -limit) dx = -limit;
    if (dx > limit) dx = limit;
    e->swipe_anim.active = 0;
    if (!e->swipe_dragging) {
        e->swipe_link_count = 0;
        e->swipe_snapshot_cards = 0;
    }
    float raw_velocity = 0.0f;
    int64_t sample_dt = sample_ms - prev_ms;
    if (sample_dt > 0 && sample_dt <= 50) {
        raw_velocity = (dx - prev_dx) / (float)sample_dt;
        float max_velocity = limit > 0 ? limit / 24.0f : 0.0f;
        if (raw_velocity < -max_velocity) raw_velocity = -max_velocity;
        if (raw_velocity > max_velocity) raw_velocity = max_velocity;
    } else if (e->swipe_has_sample && sample_ms > e->swipe_sample_ms &&
               sample_ms - e->swipe_sample_ms <= 50) {
        raw_velocity = (dx - e->swipe_sample_x) /
                       (float)(sample_ms - e->swipe_sample_ms);
    }
    if (!e->swipe_has_sample || raw_velocity * e->swipe_velocity_x <= 0.0f) {
        e->swipe_velocity_x = raw_velocity;
    } else {
        /* Low-pass same-direction sensor noise. Direction reversals are kept
         * immediate so the page never feels attached through a rubber band. */
        e->swipe_velocity_x = e->swipe_velocity_x * 0.60f + raw_velocity * 0.40f;
    }
    e->swipe_sample_x = dx;
    e->swipe_sample_ms = sample_ms;
    if (!e->swipe_has_sample) e->swipe_x = layer_ink(e) ? 0 : dx;
    e->swipe_has_sample = 1;
    e->swipe_dragging = 1;
    if (y < 0) y = 0;
    if (h < 1) h = e->fb->h;
    if (y + h > e->fb->h) h = e->fb->h - y;
    e->swipe_y = y;
    e->swipe_h = h;
    e->dirty = 1;
    return 1;
}

int layer_engine_swipe_reveal(LayerEngine* e, int direction) {
    if (!e || !e->swipe_dragging || !direction) return 0;
    if (e->swipe_transition_active || e->swipe_commit_pending) return 1;
    if (e->gpu_ready ? !request_gpu_swipe_capture(e) : !cpu_capture_swipe_snapshot(e))
        return 0;
    e->swipe_direction = direction < 0 ? -1 : 1;
    e->swipe_commit_pending = 1;
    e->swipe_base_ready = 0;
    e->dirty = 1;
    return 1;
}

int layer_engine_swipe_reveal_composited(LayerEngine* e, int direction) {
    if (!e || e->swipe_transition_active || e->swipe_commit_pending) return 0;
    if (!layer_engine_swipe_reveal(e, direction)) return 0;
    e->swipe_snapshot_cards = 1;
    return 1;
}

int layer_engine_swipe_reveal_band(LayerEngine* e, int direction,
                                   const uint32_t* band, int w, int h) {
    if (!e || !e->fb || !band || !e->swipe_dragging || !direction) return 0;
    if (e->swipe_transition_active || e->swipe_commit_pending) return 0;
    /* GL keeps its own copy of the base: it goes through the render path. */
    if (e->gpu_ready || w != e->fb->w || h != e->swipe_h) return 0;
    /* With cards the framebuffer may have them baked in, so the layer-free
     * frame must already be the base (every frame with layers keeps it). */
    if (e->count && !e->base_valid) return 0;
    if (!ensure_base(e) || !cpu_capture_swipe_snapshot(e)) return 0;
    size_t row = (size_t)w * sizeof(uint32_t);
    /* Without cards the framebuffer is the layer-free frame: make it the
     * base. Then put the neighbor into the band of both. */
    if (!e->count) memcpy(e->base, e->fb->pixels, row * e->fb->h);
    for (int y = 0; y < h; y++) {
        memcpy(e->fb->pixels + (size_t)(e->swipe_y + y) * w, band + (size_t)y * w, row);
        memcpy(e->base + (size_t)(e->swipe_y + y) * w, band + (size_t)y * w, row);
    }
    e->base_valid = 1;
    e->base_version++;
    e->fb->dirty = 1;
    e->swipe_direction = direction < 0 ? -1 : 1;
    e->swipe_commit_pending = 0;
    e->swipe_transition_active = 1;
    e->swipe_incoming_cached = 1;
    e->swipe_base_ready = 1;
    layer_damage_full(e);
    e->dirty = 1;
    return 1;
}

int layer_engine_swipe_header(LayerEngine* e, const char* owner,
                              const char* from_key, const char* to_key,
                              int direction, float lift) {
    if (!e || !owner || !from_key || !to_key || !direction) return 0;
    int from_i = find_layer(e, owner, from_key);
    int to_i = find_layer(e, owner, to_key);
    if (from_i < 0 || to_i < 0) return 0;
    int link_i = -1;
    for (int i = 0; i < e->swipe_link_count; i++) {
        if (!strcmp(e->swipe_links[i].owner, owner) &&
            !strcmp(e->swipe_links[i].from_key, from_key) &&
            !strcmp(e->swipe_links[i].to_key, to_key)) link_i = i;
    }
    if (link_i < 0) {
        if (e->swipe_link_count >= MAX_SWIPE_LINKS) return 0;
        link_i = e->swipe_link_count++;
    }
    SwipeLink* link = &e->swipe_links[link_i];
    snprintf(link->owner, sizeof(link->owner), "%s", owner);
    snprintf(link->from_key, sizeof(link->from_key), "%s", from_key);
    snprintf(link->to_key, sizeof(link->to_key), "%s", to_key);
    link->from_cy = e->layers[from_i].model[1];
    link->to_cy = e->layers[to_i].model[1];
    link->lift = lift < 0 ? -lift : lift;
    link->direction = direction < 0 ? -1 : 1;
    link->move_one = 0;
    apply_swipe_header_at_x(e);
    return 1;
}

int layer_engine_swipe_move(LayerEngine* e, const char* owner, const char* key,
                            float from_cx, float from_cy,
                            float to_cx, float to_cy,
                            float from_opacity, float to_opacity,
                            float from_scale, float to_scale) {
    if (!e || !owner || !key) return 0;
    int layer_i = find_layer(e, owner, key);
    if (layer_i < 0) return 0;
    int link_i = -1;
    for (int i = 0; i < e->swipe_link_count; i++) {
        if (e->swipe_links[i].move_one &&
            !strcmp(e->swipe_links[i].owner, owner) &&
            !strcmp(e->swipe_links[i].to_key, key)) link_i = i;
    }
    if (link_i < 0) {
        if (e->swipe_link_count >= MAX_SWIPE_LINKS) return 0;
        link_i = e->swipe_link_count++;
    }
    SwipeLink* link = &e->swipe_links[link_i];
    memset(link, 0, sizeof(*link));
    snprintf(link->owner, sizeof(link->owner), "%s", owner);
    snprintf(link->to_key, sizeof(link->to_key), "%s", key);
    link->from_cx = from_cx;
    link->from_cy = from_cy;
    link->to_cx = to_cx;
    link->to_cy = to_cy;
    link->from_opacity = from_opacity;
    link->to_opacity = to_opacity;
    link->from_scale = from_scale;
    link->to_scale = to_scale;
    link->move_one = 1;
    Layer* layer = &e->layers[layer_i];
    layer->model[0] = to_cx;
    layer->model[1] = to_cy;
    layer->model[2] = to_scale;
    layer->model[4] = to_opacity;
    apply_swipe_header_at_x(e);
    return 1;
}

int layer_engine_swipe_end(LayerEngine* e, int direction, int64_t now_ms) {
    if (!e) return 0;
    e->swipe_native = 0;   /* whoever ends it, the engine stops tracking */
    e->swipe_native_pre = 0;
    e->swipe_orphan_ms = 0;
    if (direction && !e->swipe_snapshot_valid) {
        int captured = e->gpu_ready ? request_gpu_swipe_capture(e)
                                    : cpu_capture_swipe_snapshot(e);
        if (!captured) direction = 0;
    }
    /* Start the settle at the position intended for this display frame, not
     * at the last raw callback coordinate. This avoids a one-frame release
     * discontinuity when MOVE and UP land between vsyncs. */
    advance_swipe(e, now_ms);
    e->swipe_dragging = 0;
    e->swipe_has_sample = 0;
    e->swipe_velocity_x = 0;
    e->swipe_cancel_repaint = direction == 0 && e->swipe_transition_active;
    if (!direction && e->swipe_commit_pending && !e->swipe_transition_active) {
        /* MOVE and UP can share one input batch. No neighbor frame was ever
         * presented, so discard the prepared snapshot and let the already-
         * requested JS render draw the rolled-back state directly. */
        e->swipe_commit_pending = 0;
        e->swipe_base_ready = 0;
        e->swipe_snapshot_valid = 0;
    }
    if (direction) e->swipe_direction = direction;
    e->swipe_anim.from = e->swipe_x;
    e->swipe_anim.to = direction ? (float)(-direction * e->fb->w) : 0.0f;
    e->swipe_anim.start_ms = now_ms;
    /* A short, distance-aware settle keeps a nearly completed drag from
     * feeling artificially slow while preserving enough motion for a fling. */
    float remaining = fabsf(e->swipe_anim.to - e->swipe_anim.from);
    float fraction = e->fb->w > 0 ? remaining / e->fb->w : 1.0f;
    int duration = (int)(150.0f + 150.0f * fraction);
    if (duration < 150) duration = 150;
    if (duration > 300) duration = 300;
    if (layer_ink(e)) duration = 0;
    e->swipe_anim.duration_ms = duration;
    /* The page is already moving at the finger's speed: ease in from rest
     * reads as a stall on release, so the settle only decelerates. */
    e->swipe_anim.ease = LAYER_EASE_OUT;
    e->swipe_anim.active = fabsf(e->swipe_anim.to - e->swipe_anim.from) > .5f;
    if (direction && !e->swipe_transition_active && !e->swipe_commit_pending) {
        e->swipe_commit_pending = 1;
        e->swipe_base_ready = 0;
    }
    /* The settle waits for the incoming page (advance_swipe). Make sure one
     * JS render comes even if the widget's onInput asked for none. */
    if (direction && e->swipe_commit_pending) e->repaint_requested = 1;
    if (!e->swipe_anim.active && !direction) {
        e->swipe_x = 0;
        if (e->swipe_cancel_repaint) {
            e->swipe_cancel_repaint = 0;
            e->repaint_requested = 1;
        }
    }
    e->dirty = 1;
    return 1;
}

int layer_engine_take_repaint(LayerEngine* e) {
    if (!e || !e->repaint_requested) return 0;
    e->repaint_requested = 0;
    return 1;
}

/* ---- Cadence ---------------------------------------------------------- */

void layer_engine_set_cadence(LayerEngine* e, int cadence) {
    if (!e) return;
    layer_engine_app_lock(e);
    e->cadence = cadence == LAYER_CADENCE_VSYNC || cadence == LAYER_CADENCE_INK
               ? cadence : LAYER_CADENCE_AUTO;
    e->damage_stale = 1;
    e->dirty = 1;
    layer_engine_app_unlock(e);
}

int layer_engine_cadence(const LayerEngine* e) {
    if (!e) return LAYER_CADENCE_VSYNC;
    if (e->cadence == LAYER_CADENCE_VSYNC || e->cadence == LAYER_CADENCE_INK)
        return e->cadence;
    return e->fb && e->fb->w == 600 && e->fb->h == 800
         ? LAYER_CADENCE_INK : LAYER_CADENCE_VSYNC;
}

int layer_ink(const LayerEngine* e) {
    return layer_engine_cadence(e) == LAYER_CADENCE_INK;
}

void layer_engine_set_ink_frame_ms(LayerEngine* e, int ms) {
    if (e) e->ink_min_frame_ms = ms < 0 ? 0 : ms;
}

void layer_engine_set_background(LayerEngine* e, uint32_t abgr) {
    if (!e) return;
    layer_engine_app_lock(e);
    if (e->background_abgr != abgr) {
        e->background_abgr = abgr;
        e->dirty = 1;
    }
    layer_engine_app_unlock(e);
}

/* ---- Damage -----------------------------------------------------------
 * Each layer remembers a signature of everything that decides its pixels and
 * the screen box it covered when damage was last collected. A layer whose
 * signature changed damages its old box and its new one; a released layer
 * damages its old box. A JS render (new base) damages everything. */

int layer_swipe_visible(const LayerEngine* e) {
    return e->swipe_dragging || e->swipe_anim.active ||
           e->swipe_commit_pending || e->swipe_transition_active;
}

void damage_add(LayerEngine* e, const int box[4]) {
    if (box[2] <= box[0] || box[3] <= box[1]) return;
    if (!e->damage_any) {
        memcpy(e->damage_box, box, sizeof(e->damage_box));
        e->damage_any = 1;
        return;
    }
    if (box[0] < e->damage_box[0]) e->damage_box[0] = box[0];
    if (box[1] < e->damage_box[1]) e->damage_box[1] = box[1];
    if (box[2] > e->damage_box[2]) e->damage_box[2] = box[2];
    if (box[3] > e->damage_box[3]) e->damage_box[3] = box[3];
}

void layer_damage_full(LayerEngine* e) {
    if (e) e->damage_full = 1;
}

/* The screen pixels a layer can write: its projected bounds, clamped to the
 * framebuffer. The software compositor walks exactly this box. */
int layer_screen_box(const LayerEngine* e, int slot, int box[4]) {
    const Layer* l = &e->layers[slot];
    box[0] = box[1] = box[2] = box[3] = 0;
    if (!l->content || !e->fb ||
        SOA(e->present_fields, LAYER_FIELD_OPACITY, slot) <= .001f) return 0;
    float qx[4], qy[4];
    project_layer_point(e, slot, 0, 0, &qx[0], &qy[0]);
    project_layer_point(e, slot, 0, l->h, &qx[1], &qy[1]);
    project_layer_point(e, slot, l->w, 0, &qx[2], &qy[2]);
    project_layer_point(e, slot, l->w, l->h, &qx[3], &qy[3]);
    float minx = qx[0], maxx = qx[0], miny = qy[0], maxy = qy[0];
    for (int q = 1; q < 4; q++) {
        if (qx[q] < minx) minx = qx[q];
        if (qx[q] > maxx) maxx = qx[q];
        if (qy[q] < miny) miny = qy[q];
        if (qy[q] > maxy) maxy = qy[q];
    }
    int x0 = (int)floorf(minx), x1 = (int)ceilf(maxx);
    int y0 = (int)floorf(miny), y1 = (int)ceilf(maxy);
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > e->fb->w) x1 = e->fb->w;
    if (y1 > e->fb->h) y1 = e->fb->h;
    if (x1 <= x0 || y1 <= y0) return 0;
    box[0] = x0; box[1] = y0; box[2] = x1; box[3] = y1;
    return 1;
}

static uint32_t mix32(uint32_t h, uint32_t v) {
    h ^= v;
    h *= 16777619u;
    return h ^ (h >> 15);
}

static uint32_t mixf(uint32_t h, float f) {
    uint32_t v;
    memcpy(&v, &f, sizeof(v));
    return mix32(h, v);
}

/* Everything that decides a layer's pixels: its content, and the transform,
 * opacity and clip of it and every ancestor. */
static uint32_t layer_damage_sig(const LayerEngine* e, int slot) {
    static const int fields[] = {
        LAYER_FIELD_POS_X, LAYER_FIELD_POS_Y, LAYER_FIELD_BOUNDS_W,
        LAYER_FIELD_BOUNDS_H, LAYER_FIELD_ANCHOR_X, LAYER_FIELD_ANCHOR_Y,
        LAYER_FIELD_MAT_0, LAYER_FIELD_MAT_1, LAYER_FIELD_MAT_3,
        LAYER_FIELD_MAT_4, LAYER_FIELD_MAT_5, LAYER_FIELD_MAT_7,
        LAYER_FIELD_MAT_12, LAYER_FIELD_MAT_13, LAYER_FIELD_MAT_15,
    };
    const Layer* l = &e->layers[slot];
    const LayerTexture* t = l->content;
    uint32_t h = 2166136261u;
    h = mix32(h, (uint32_t)(uintptr_t)t);
    if (t) { h = mix32(h, t->signature); h = mix32(h, t->version); }
    h = mix32(h, (uint32_t)l->w);
    h = mix32(h, (uint32_t)l->h);
    h = mix32(h, (uint32_t)l->z);
    h = mixf(h, SOA(e->present_fields, LAYER_FIELD_OPACITY, slot));
    for (int p = slot, depth = 0; p >= 0 && depth < 64;
         p = e->layers[p].parent_slot, depth++) {
        const Layer* a = &e->layers[p];
        for (size_t i = 0; i < sizeof(fields) / sizeof(fields[0]); i++)
            h = mixf(h, SOA(e->present_fields, fields[i], p));
        h = mix32(h, (uint32_t)a->parent_slot);
        h = mix32(h, (uint32_t)a->clip_enabled);
        if (a->clip_enabled) {
            h = mixf(h, a->clip_x); h = mixf(h, a->clip_y);
            h = mixf(h, a->clip_w); h = mixf(h, a->clip_h);
        }
    }
    return h;
}

/* Fold this frame's changes into the pending damage. Call after the model has
 * advanced to the frame being drawn, before drawing it. */
void collect_damage(LayerEngine* e) {
    if (!e || !e->fb) return;
    int full = e->damage_full || e->damage_stale || !e->damage_enabled;
    for (int i = 0; i < e->count; i++) {
        int slot = e->active_slots[i];
        Layer* l = &e->layers[slot];
        if (e->gl_frame_ran && l->content && l->content->gl_surface_handle)
            l->damage_force = 1;
        uint32_t sig = layer_damage_sig(e, slot);
        if (!full && l->damage_valid && !l->damage_force && sig == l->damage_sig)
            continue;
        int box[4];
        layer_screen_box(e, slot, box);
        if (!full) {
            if (l->damage_valid) damage_add(e, l->damage_box);
            damage_add(e, box);
        }
        memcpy(l->damage_box, box, sizeof(l->damage_box));
        l->damage_sig = sig;
        l->damage_valid = 1;
        l->damage_force = 0;
    }
    /* A page transition draws the viewport shifted, so a change anywhere in
     * it, or of the shift itself, repaints the whole viewport. */
    int visible = layer_swipe_visible(e);
    uint32_t swipe_sig = 0;
    int viewport[4] = { 0, e->swipe_y, e->fb->w, e->swipe_y + e->swipe_h };
    if (visible) {
        swipe_sig = mix32(2166136261u, (uint32_t)lrintf(e->swipe_x));
        swipe_sig = mix32(swipe_sig, (uint32_t)e->swipe_direction);
        swipe_sig = mix32(swipe_sig, (uint32_t)(e->swipe_transition_active |
                                                e->swipe_snapshot_valid << 1));
        swipe_sig = mix32(swipe_sig, (uint32_t)e->swipe_y);
        swipe_sig = mix32(swipe_sig, (uint32_t)e->swipe_h);
        swipe_sig |= 1;
    }
    if (swipe_sig != e->swipe_damage_sig) {
        damage_add(e, e->swipe_damage_box);
        if (visible) damage_add(e, viewport);
    }
    if (visible && e->damage_any) damage_add(e, viewport);
    e->swipe_damage_sig = swipe_sig;
    if (visible) memcpy(e->swipe_damage_box, viewport, sizeof(viewport));
    else memset(e->swipe_damage_box, 0, sizeof(e->swipe_damage_box));
    if (full) e->damage_full = 1;
    e->damage_stale = 0;
    e->gl_frame_ran = 0;
}

/* Hand the pending damage to the compositor about to draw it (x0,y0,x1,y1).
 * Returns 0 when nothing changed. */
int take_damage(LayerEngine* e, int out_box[4]) {
    int any = 0;
    if (e->damage_full && e->fb) {
        out_box[0] = out_box[1] = 0;
        out_box[2] = e->fb->w; out_box[3] = e->fb->h;
        any = 1;
    } else if (e->damage_any) {
        memcpy(out_box, e->damage_box, sizeof(e->damage_box));
        any = 1;
    } else {
        out_box[0] = out_box[1] = out_box[2] = out_box[3] = 0;
    }
    memcpy(e->last_damage, out_box, sizeof(e->last_damage));
    e->last_damage_any = any;
    /* Whoever takes the damage draws it somewhere else than the software
     * compositor's last frame, unless that is the caller (compose_damage puts
     * the flag back). */
    e->front_valid = 0;
    e->damage_full = 0;
    e->damage_any = 0;
    return any;
}

int layer_engine_damage(const LayerEngine* e, int out_xywh[4]) {
    if (!e || !e->last_damage_any) {
        if (out_xywh) out_xywh[0] = out_xywh[1] = out_xywh[2] = out_xywh[3] = 0;
        return 0;
    }
    if (out_xywh) {
        out_xywh[0] = e->last_damage[0];
        out_xywh[1] = e->last_damage[1];
        out_xywh[2] = e->last_damage[2] - e->last_damage[0];
        out_xywh[3] = e->last_damage[3] - e->last_damage[1];
    }
    return 1;
}

void layer_engine_set_cpu_fast_path(LayerEngine* e, int enabled) {
    if (!e) return;
    layer_engine_app_lock(e);
    e->cpu_general_only = !enabled;
    layer_engine_app_unlock(e);
}

void layer_engine_set_cpu_verify(LayerEngine* e, int enabled) {
    if (e) e->cpu_verify = enabled != 0;
}

int layer_engine_cpu_verify(const LayerEngine* e, int* mismatches) {
    if (mismatches) *mismatches = e ? e->cpu_verify_mismatches : 0;
    return e ? e->cpu_verify_frames : 0;
}

void layer_engine_set_damage_tracking(LayerEngine* e, int enabled) {
    if (!e) return;
    layer_engine_app_lock(e);
    e->damage_enabled = enabled != 0;
    e->damage_stale = 1;
    e->dirty = 1;
    layer_engine_app_unlock(e);
}
