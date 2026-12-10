/* engine/shape.c -- Text shaping: a UTF-8 line turned into positioned glyphs.
 * Part of the Berrry widget engine; see docs/architecture.md.
 *
 * raster.c rasterizes with stb_truetype; this file decides which glyphs go
 * where. A line is itemized into runs of one face (the primary, else the
 * first face in the fallback chain that covers the character), one bidi
 * embedding level (engine/bidi.c, only when the line holds a right-to-left
 * character) and one script. Each run is shaped by HarfBuzz over the same
 * font bytes stbtt reads (GPOS kerning, ligatures, Arabic joining, Indic and
 * USE reordering, mark positioning), the runs are put in visual order, and the
 * HarfBuzz positions are scaled by the stbtt scale of that face, so a fallback
 * face keeps raster.c's face_scale (the primary's em).
 *
 * Results are cached per thread, like the glyph cache: a frame redraws the
 * same strings, so the steady state is a hash, a memcmp and the glyph loop.
 * BERRRY_SHAPING=0 brings back the legacy layout (stbtt advances, the old
 * 'kern' table, no ligatures or bidi) through the same cache and draw path.
 *
 * The vendored libraries (engine/vendor/, versions in NOTICE.md) build with
 * engine/vendor/harfbuzz/config-override.h: shaping only, no outlines. */
#include "engine.h"
#include "hb.h"
#include "hb-ot.h"
#include "bidi.h"

/* ---- HarfBuzz font per face ---------------------------------------------- */

static hb_font_t *face_hb_font(TtfFont *f) {
    hb_font_t *hf = (hb_font_t *)__atomic_load_n(&f->hb_font, __ATOMIC_ACQUIRE);
    if (hf) return hf;
    hb_blob_t *blob = hb_blob_create((const char *)f->data, (unsigned int)f->len,
                                     HB_MEMORY_MODE_READONLY, NULL, NULL);
    /* Face index 0: load_ttf_face hands stbtt the first face of a collection. */
    hb_face_t *face = hb_face_create(blob, 0);
    hb_blob_destroy(blob);
    unsigned int upem = hb_face_get_upem(face);
    hf = hb_font_create(face);
    hb_face_destroy(face);
    /* Positions come back in font units; the caller multiplies by the stbtt
     * scale (pixels per unit), so both libraries agree on every size. */
    hb_font_set_scale(hf, (int)upem, (int)upem);
    void *expected = NULL;
    if (!__atomic_compare_exchange_n(&f->hb_font, &expected, (void *)hf, 0,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        hb_font_destroy(hf); /* another thread won the race */
        hf = (hb_font_t *)expected;
    }
    return hf;
}

void text_shape_face_closed(TtfFont *face) {
    if (face && face->hb_font) {
        hb_font_destroy((hb_font_t *)face->hb_font);
        face->hb_font = NULL;
    }
}

static int shaping_enabled(void) {
    static int on = -1;
    if (on < 0) {
        const char *e = getenv("BERRRY_SHAPING");
        on = !(e && e[0] == '0');
    }
    return on;
}

/* ---- per-thread scratch ---------------------------------------------------- */

typedef struct {
    uint32_t *cps;
    TtfFont **faces;
    uint8_t *levels;
    void *bidi_work; /* bidi_work_size(cap) bytes */
    hb_script_t *scripts;
    int cap;
    int *run_start, *run_len, run_cap;
} ShapeScratch;
static __thread ShapeScratch g_sc;
static __thread hb_buffer_t *g_hb_buf;

static int scratch_reserve(int n) {
    if (n <= g_sc.cap) return 1;
    int cap = n < 64 ? 64 : n;
    void *p;
#define GROW(field)                                                       \
    p = realloc(g_sc.field, (size_t)cap * sizeof(*g_sc.field));           \
    if (!p) return 0;                                                     \
    g_sc.field = p;
    GROW(cps) GROW(faces) GROW(levels) GROW(scripts)
#undef GROW
    p = realloc(g_sc.bidi_work, bidi_work_size(cap));
    if (!p) return 0;
    g_sc.bidi_work = p;
    g_sc.cap = cap;
    return 1;
}

static int runs_reserve(int n) {
    if (n <= g_sc.run_cap) return 1;
    int cap = n < 32 ? 32 : n * 2;
    int *a = (int *)realloc(g_sc.run_start, (size_t)cap * sizeof(int));
    if (!a) return 0;
    g_sc.run_start = a;
    int *b = (int *)realloc(g_sc.run_len, (size_t)cap * sizeof(int));
    if (!b) return 0;
    g_sc.run_len = b;
    g_sc.run_cap = cap;
    return 1;
}

/* Output glyphs, grown as runs are appended. */
static int out_reserve(ShapedText *t, int *cap, int n) {
    if (n <= *cap) return 1;
    int c = *cap ? *cap : 16;
    while (c < n) c *= 2;
    ShapedGlyph *g = (ShapedGlyph *)realloc(t->glyphs, (size_t)c * sizeof(ShapedGlyph));
    if (!g) return 0;
    t->glyphs = g;
    *cap = c;
    return 1;
}

static int utf8_next(const unsigned char **pp, const unsigned char *end) {
    const unsigned char *p = *pp;
    int cp = 0xfffd, len = 1;
    if (p[0] < 0x80) {
        cp = p[0];
    } else if (p[0] >= 0xc2 && p[0] < 0xe0) {
        cp = p[0] & 0x1f; len = 2;
    } else if (p[0] >= 0xe0 && p[0] < 0xf0) {
        cp = p[0] & 0x0f; len = 3;
    } else if (p[0] >= 0xf0 && p[0] < 0xf5) {
        cp = p[0] & 0x07; len = 4;
    }
    for (int i = 1; i < len; i++) {
        if (p + i >= end || (p[i] & 0xc0) != 0x80) {
            cp = 0xfffd;
            len = i;
            break;
        }
        cp = (cp << 6) | (p[i] & 0x3f);
    }
    *pp = p + len;
    return cp;
}

/* ---- legacy layout (BERRRY_SHAPING=0) ------------------------------------- */

/* Exactly the old per-codepoint walk: the resolved face's stbtt advance, the
 * old 'kern' table between two primary-face glyphs, logical order. */
static int layout_legacy(TtfFont *font, float scale, const char *s, int len,
                         ShapedText *t, int *cap) {
    const unsigned char *p = (const unsigned char *)s, *end = p + len;
    float cx = 0.0f;
    int prev_cp = 0, n = 0;
    while (p < end) {
        int cp = 0;
        TtfFont *face = ttf_resolve(font, utf8_next(&p, end), &cp);
        if (!cp || !face) continue;
        float fscale = ttf_face_scale(font, face, scale);
        if (prev_cp && face == font) {
            cx += (float)stbtt_GetCodepointKernAdvance(&face->info, prev_cp, cp) * fscale;
        }
        if (!out_reserve(t, cap, n + 1)) return 0;
        ShapedGlyph *g = &t->glyphs[n++];
        g->face = face;
        g->scale = fscale;
        g->x = cx;
        g->y = 0.0f;
        g->gid = stbtt_FindGlyphIndex(&face->info, cp);
        int advance = 0, lsb = 0;
        stbtt_GetCodepointHMetrics(&face->info, cp, &advance, &lsb);
        cx += (float)advance * fscale;
        prev_cp = (face == font) ? cp : 0;
    }
    t->count = n;
    t->width = cx;
    t->subpixel = 0;
    return 1;
}

/* ---- shaped layout --------------------------------------------------------- */

/* Unicode Default_Ignorable_Code_Point (the parts that occur in text): drawn
 * as nothing, shaped with the character before them (ZWJ, variation
 * selectors, bidi marks). */
static int default_ignorable(uint32_t c) {
    return c == 0xAD || c == 0x34F || c == 0x61C || c == 0x115F || c == 0x1160 ||
           c == 0x17B4 || c == 0x17B5 || (c >= 0x180B && c <= 0x180F) ||
           (c >= 0x200B && c <= 0x200F) || (c >= 0x202A && c <= 0x202E) ||
           (c >= 0x2060 && c <= 0x206F) || c == 0x3164 || (c >= 0xFE00 && c <= 0xFE0F) ||
           c == 0xFEFF || c == 0xFFA0 || (c >= 0xFFF0 && c <= 0xFFF8) ||
           (c >= 0x1BCA0 && c <= 0x1BCA3) || (c >= 0x1D173 && c <= 0x1D17A) ||
           (c >= 0xE0000 && c <= 0xE0FFF);
}

/* Could c be right-to-left? Lets a left-to-right line skip the bidi pass. */
static int maybe_rtl(uint32_t c) {
    return (c >= 0x0590 && c <= 0x08FF) || (c >= 0xFB1D && c <= 0xFDFF) ||
           (c >= 0xFE70 && c <= 0xFEFE) || (c >= 0x10800 && c <= 0x10FFF) ||
           (c >= 0x1E800 && c <= 0x1EFFF) || c == 0x200F || c == 0x202B || c == 0x202E ||
           c == 0x2067;
}

static int face_has(TtfFont *f, uint32_t cp) {
    return f && f->loaded && stbtt_FindGlyphIndex(&f->info, (int)cp) != 0;
}

static int layout_shaped(TtfFont *font, float scale, const char *s, int len,
                         ShapedText *t, int *cap) {
    t->count = 0;
    t->width = 0.0f;
    t->subpixel = 1;
    if (!scratch_reserve(len + 1)) return 0;
    hb_unicode_funcs_t *uf = hb_unicode_funcs_get_default();

    /* Decode, drop control characters (the legacy walk drew nothing for
     * them either), pick a face per character. */
    const unsigned char *p = (const unsigned char *)s, *end = p + len;
    int n = 0, rtl = 0;
    int qmark = face_has(font, '?');
    while (p < end) {
        uint32_t cp = (uint32_t)utf8_next(&p, end);
        if (cp < 32 || cp == 0x7f) continue;
        TtfFont *face = NULL;
        int ign = default_ignorable(cp);
        hb_unicode_general_category_t gc = hb_unicode_general_category(uf, cp);
        int mark = gc == HB_UNICODE_GENERAL_CATEGORY_NON_SPACING_MARK ||
                   gc == HB_UNICODE_GENERAL_CATEGORY_SPACING_MARK ||
                   gc == HB_UNICODE_GENERAL_CATEGORY_ENCLOSING_MARK;
        /* A mark or a joiner stays in its base's face so the cluster shapes
         * together (HarfBuzz hides an ignorable the face lacks). */
        if (n > 0 && (ign || (mark && face_has(g_sc.faces[n - 1], cp)))) {
            face = g_sc.faces[n - 1];
        } else {
            face = ttf_face_for(font, (int)cp);
        }
        if (!face) {
            if (ign) {
                face = font;
            } else if (mark) {
                continue; /* an accent nothing can draw: the base alone, not "g?" */
            } else if (qmark) {
                cp = '?'; /* nothing in the chain has it: the legacy '?' */
                face = font;
            } else {
                face = font;
            }
        }
        if (maybe_rtl(cp)) rtl = 1;
        g_sc.cps[n] = cp;
        g_sc.faces[n] = face;
        n++;
    }
    if (n == 0) return 1;

    /* Bidi levels for the line, whose direction comes from its first strong
     * character (P2/P3); L1 already sent trailing whitespace back to the
     * paragraph level. */
    uint8_t *lv = g_sc.levels;
    if (!rtl || bidi_levels(g_sc.cps, NULL, n, BIDI_DIR_AUTO, lv, g_sc.bidi_work) < 0) {
        memset(lv, 0, (size_t)n);
    }

    /* Scripts: Common and Inherited characters take the script around them
     * (the one before, else the first one after; Latin when the line has
     * none), so "12:30" shapes the same alone and after a word. */
    {
        hb_script_t last = HB_SCRIPT_INVALID;
        int pending = 0;
        for (int i = 0; i < n; i++) {
            hb_script_t sc = hb_unicode_script(uf, g_sc.cps[i]);
            if (sc == HB_SCRIPT_COMMON || sc == HB_SCRIPT_INHERITED || sc == HB_SCRIPT_UNKNOWN) {
                if (last == HB_SCRIPT_INVALID) {
                    pending++;
                    continue;
                }
                sc = last;
            } else if (last == HB_SCRIPT_INVALID) {
                for (int k = i - pending; k < i; k++) g_sc.scripts[k] = sc;
                pending = 0;
            }
            last = sc;
            g_sc.scripts[i] = sc;
        }
        for (int k = n - pending; k < n; k++) g_sc.scripts[k] = HB_SCRIPT_LATIN;
    }

    /* Runs of one face, level and script, in logical order. */
    int nruns = 0;
    int maxlv = 0, minodd = 1000;
    for (int i = 0; i < n; i++) {
        if (i == 0 || g_sc.faces[i] != g_sc.faces[i - 1] || lv[i] != lv[i - 1] ||
            g_sc.scripts[i] != g_sc.scripts[i - 1]) {
            if (!runs_reserve(nruns + 1)) return 0;
            g_sc.run_start[nruns] = i;
            g_sc.run_len[nruns] = 0;
            nruns++;
            if (lv[i] > maxlv) maxlv = lv[i];
            if ((lv[i] & 1) && lv[i] < minodd) minodd = lv[i];
        }
        g_sc.run_len[nruns - 1]++;
    }
    /* L2: from the highest level down to the lowest odd one, reverse every
     * maximal sequence of runs at that level or above. */
    for (int level = maxlv; level >= minodd && level > 0; level--) {
        for (int a = 0; a < nruns;) {
            if (lv[g_sc.run_start[a]] < level) {
                a++;
                continue;
            }
            int b = a;
            while (b + 1 < nruns && lv[g_sc.run_start[b + 1]] >= level) b++;
            for (int i = a, j = b; i < j; i++, j--) {
                int ts = g_sc.run_start[i], tl = g_sc.run_len[i];
                g_sc.run_start[i] = g_sc.run_start[j];
                g_sc.run_len[i] = g_sc.run_len[j];
                g_sc.run_start[j] = ts;
                g_sc.run_len[j] = tl;
            }
            a = b + 1;
        }
    }

    if (!g_hb_buf) {
        g_hb_buf = hb_buffer_create();
        if (!hb_buffer_allocation_successful(g_hb_buf)) return 0;
    }
    hb_buffer_t *buf = g_hb_buf;
    hb_language_t lang = hb_language_get_default();
    float pen = 0.0f;
    int count = 0;
    for (int r = 0; r < nruns; r++) {
        int start = g_sc.run_start[r], rlen = g_sc.run_len[r];
        TtfFont *face = g_sc.faces[start];
        float fscale = ttf_face_scale(font, face, scale);
        hb_buffer_clear_contents(buf);
        /* The whole line as context, so joining and contextual forms see
         * the neighbours of a run. */
        hb_buffer_add_codepoints(buf, g_sc.cps, n, (unsigned int)start, rlen);
        hb_buffer_set_direction(buf, (lv[start] & 1) ? HB_DIRECTION_RTL : HB_DIRECTION_LTR);
        hb_buffer_set_script(buf, g_sc.scripts[start]);
        hb_buffer_set_language(buf, lang);
        hb_shape(face_hb_font(face), buf, NULL, 0);
        unsigned int gn = 0;
        hb_glyph_info_t *info = hb_buffer_get_glyph_infos(buf, &gn);
        hb_glyph_position_t *pos = hb_buffer_get_glyph_positions(buf, NULL);
        if (!out_reserve(t, cap, count + (int)gn)) return 0;
        for (unsigned int i = 0; i < gn; i++) {
            ShapedGlyph *g = &t->glyphs[count++];
            g->face = face;
            g->scale = fscale;
            g->gid = (int)info[i].codepoint;
            g->x = pen + (float)pos[i].x_offset * fscale;
            g->y = -(float)pos[i].y_offset * fscale;
            pen += (float)pos[i].x_advance * fscale;
        }
    }
    t->count = count;
    t->width = pen;
    return 1;
}

/* ---- the cache ----------------------------------------------------------- */

#define SHAPE_SLOTS 1024
#define SHAPE_PROBE 8
#define SHAPE_MAX_BYTES (2u << 20)
/* Longer lines are laid out every call instead of cached. */
#define SHAPE_MAX_LEN 4096
typedef struct {
    char *str;
    int len, gen, legacy;
    uint32_t hash, stamp;
    TtfFont *font;
    const unsigned char *data;
    float scale;
    size_t bytes;
    ShapedText text;
} ShapeEntry;
static __thread ShapeEntry *g_shapes;
static __thread size_t g_shape_bytes;
static __thread uint32_t g_shape_clock;
static __thread ShapedText g_shape_spare;
static __thread int g_shape_spare_cap;

static void shape_entry_free(ShapeEntry *e) {
    free(e->str);
    free(e->text.glyphs);
    g_shape_bytes -= e->bytes;
    memset(e, 0, sizeof(*e));
}

static void shape_cache_flush(void) {
    for (int i = 0; i < SHAPE_SLOTS; i++) {
        if (g_shapes[i].str) shape_entry_free(&g_shapes[i]);
    }
    g_shape_bytes = 0;
}

static int layout(TtfFont *font, float scale, const char *s, int len, int legacy,
                  ShapedText *t, int *cap) {
    return legacy ? layout_legacy(font, scale, s, len, t, cap)
                  : layout_shaped(font, scale, s, len, t, cap);
}

const ShapedText *text_shape(TtfFont *font, float scale, const char *s) {
    if (!font || !font->loaded || !s) return NULL;
    int legacy = !shaping_enabled();
    size_t slen = strlen(s);
    int len = slen > (size_t)INT32_MAX / 8 ? INT32_MAX / 8 : (int)slen;
    if (len > SHAPE_MAX_LEN) {
        if (!layout(font, scale, s, len, legacy, &g_shape_spare, &g_shape_spare_cap)) return NULL;
        return &g_shape_spare;
    }
    if (!g_shapes) {
        g_shapes = (ShapeEntry *)calloc(SHAPE_SLOTS, sizeof(ShapeEntry));
        if (!g_shapes) return NULL;
    }
    int gen = text_glyph_generation();
    uint32_t scale_bits;
    memcpy(&scale_bits, &scale, sizeof(scale_bits));
    uint32_t h = 2166136261u;
    for (int i = 0; i < len; i++) h = (h ^ (unsigned char)s[i]) * 16777619u;
    h ^= (uint32_t)(uintptr_t)font * 2654435761u ^ scale_bits * 40503u ^ (uint32_t)legacy;
    uint32_t now = ++g_shape_clock;
    /* Victim: an empty slot, else a stale one, else the least recently used. */
    ShapeEntry *victim = NULL;
    int vrank = -1;
    uint32_t vage = 0;
    for (int i = 0; i < SHAPE_PROBE; i++) {
        ShapeEntry *e = &g_shapes[(h + (uint32_t)i) % SHAPE_SLOTS];
        if (e->str && e->hash == h && e->len == len && e->font == font &&
            e->data == font->data && e->scale == scale && e->gen == gen &&
            e->legacy == legacy && memcmp(e->str, s, (size_t)len) == 0) {
            e->stamp = now;
            return &e->text;
        }
        int rank = !e->str ? 2 : e->gen != gen ? 1 : 0;
        uint32_t age = now - e->stamp;
        if (rank > vrank || (rank == vrank && age > vage)) {
            victim = e;
            vrank = rank;
            vage = age;
        }
    }
    if (victim->str) shape_entry_free(victim);
    int cap = 0;
    ShapedText t = {0};
    if (!layout(font, scale, s, len, legacy, &t, &cap)) {
        free(t.glyphs);
        return NULL;
    }
    size_t bytes = (size_t)len + 1 + (size_t)cap * sizeof(ShapedGlyph);
    if (g_shape_bytes + bytes > SHAPE_MAX_BYTES) shape_cache_flush();
    victim->str = (char *)malloc((size_t)len + 1);
    if (!victim->str) {
        /* Not cached: hand out the layout through the spare slot. */
        free(g_shape_spare.glyphs);
        g_shape_spare = t;
        g_shape_spare_cap = cap;
        return &g_shape_spare;
    }
    memcpy(victim->str, s, (size_t)len);
    victim->str[len] = 0;
    victim->len = len;
    victim->gen = gen;
    victim->legacy = legacy;
    victim->hash = h;
    victim->stamp = now;
    victim->font = font;
    victim->data = font->data;
    victim->scale = scale;
    victim->bytes = bytes;
    victim->text = t;
    g_shape_bytes += bytes;
    return &victim->text;
}
