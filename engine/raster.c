/* engine/raster.c -- The RGBA32 raster: pixel buffer, dirty tiles + shadow diff, shapes, TTF fonts and text, images and blits.
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"
#define STB_TRUETYPE_IMPLEMENTATION
#include "stb_truetype.h"
#define STB_IMAGE_IMPLEMENTATION
#define STBI_NO_SIMD
#define STBI_ONLY_PNG
#define STBI_ONLY_JPEG
#define STBI_ONLY_BMP
#define STBI_ONLY_GIF
#include "stb_image.h"
/* The engine owns the PNG writer for every host (--out-png, the Android
 * host's testbed.json and _tbSavePng). */
#define STB_IMAGE_WRITE_IMPLEMENTATION
#include "stb_image_write.h"

static void close_ttf_face(TtfFont *font);
static void close_ttf_fonts(Runner *r);
static int load_ttf_face(TtfFont *font, const char *path);
static TtfFont *append_fallback_face(TtfFont ***tailp, const char *path);
static TtfFont *build_fallback_chain(const char *fonts_dir);
static int load_joined_ttf_face(TtfFont *font, const char *dir, const char *name);
static int in_clip(Runner *r, int x, int y);
static int current_alpha_byte(Runner *r, int alpha);
static uint32_t blend_px(uint32_t dst, uint32_t color, int alpha);
static void put_pixel(Runner *r, int x, int y, uint32_t color);
static TtfFont *current_ttf_font(Runner *r);
static float ttf_scale(Runner *r, TtfFont *font);
static int ttf_text_width(Runner *r, const char *s);
static int ttf_text_height(Runner *r);
static void ttf_draw_text(Runner *r, int x, int y, const char *s, uint32_t color);
static const char *glyph_for(char ch);
static int glyph_scale(Runner *r);
static int normalize_bayer_levels(int levels);
static void blit_luma_scaled(Runner *r, const uint8_t *src, int sw, int sh,
                             int dx, int dy, int dw, int dh,
                             int dither, int dither_levels);
static void parse_dither_options(JSContext *ctx, JSValueConst opts, int *dither, int *levels);
static uint8_t *image_load_rgba(const char *path, int *out_w, int *out_h);
static uint8_t *image_load_luma(const char *path, int *out_w, int *out_h);
static char *js_image_path(JSContext *ctx, JSValueConst v);
static JSValue make_image_pixels(JSContext *ctx, const char *path, const char *format);

/* Rasterized glyphs, per thread (each runner draws on one thread). stbtt
 * rasterizes from the outline on every call, which made fillText most of a
 * frame at the iPad's 2x sizes. Keyed by the face's font bytes, scale, glyph
 * id and horizontal phase (the scale, not the font size: a fallback face's
 * scale also depends on the primary face it stands in for; the phase is the
 * quarter pixel a shaped glyph's pen lands on, 0 for the legacy layout);
 * closing any face bumps the generation, so a new font loaded at the same
 * address never reads the old one's glyphs. */
#define GLYPH_CACHE_SLOTS 2048
#define GLYPH_CACHE_PROBE 8
#define GLYPH_CACHE_MAX_BYTES (8u << 20)
/* Horizontal phases per pixel a shaped glyph is rasterized at. */
#define GLYPH_SUBPIXEL 4
typedef struct {
    const unsigned char *data;
    unsigned char *bitmap;
    float scale;
    int gid, sub, gen;
    int w, h, xoff, yoff;
} GlyphEntry;
static __thread GlyphEntry *g_glyphs;
static __thread size_t g_glyph_bytes;
static int g_glyph_gen = 1;

static void glyph_cache_flush(void) {
    if (!g_glyphs) return;
    for (int i = 0; i < GLYPH_CACHE_SLOTS; i++) stbtt_FreeBitmap(g_glyphs[i].bitmap, NULL);
    memset(g_glyphs, 0, GLYPH_CACHE_SLOTS * sizeof(GlyphEntry));
    g_glyph_bytes = 0;
}

int text_glyph_generation(void) {
    return __atomic_load_n(&g_glyph_gen, __ATOMIC_RELAXED);
}

/* Glyph gid's coverage bitmap shifted right by sub/GLYPH_SUBPIXEL pixel
 * (NULL for an empty one, e.g. space). Owned by the cache: valid until the
 * next call on this thread. */
static const unsigned char *glyph_bitmap(TtfFont *face, float fscale, int gid, int sub,
                                         int *w, int *h, int *xoff, int *yoff) {
    *w = *h = *xoff = *yoff = 0;
    if (!g_glyphs) g_glyphs = (GlyphEntry *)calloc(GLYPH_CACHE_SLOTS, sizeof(GlyphEntry));
    if (!g_glyphs) {
        return NULL;
    }
    int gen = __atomic_load_n(&g_glyph_gen, __ATOMIC_RELAXED);
    uint32_t scale_bits;
    memcpy(&scale_bits, &fscale, sizeof(scale_bits));
    uint32_t hsh = (uint32_t)(uintptr_t)face->data * 2654435761u ^
                   scale_bits * 40503u ^ (uint32_t)gid * 2246822519u ^ (uint32_t)sub * 3266489917u;
    GlyphEntry *slot = NULL;
    for (int i = 0; i < GLYPH_CACHE_PROBE; i++) {
        GlyphEntry *g = &g_glyphs[(hsh + (uint32_t)i) % GLYPH_CACHE_SLOTS];
        if (g->data == face->data && g->scale == fscale && g->gid == gid && g->sub == sub &&
            g->gen == gen) {
            *w = g->w; *h = g->h; *xoff = g->xoff; *yoff = g->yoff;
            return g->bitmap;
        }
        if (!slot && (!g->data || g->gen != gen)) slot = g;
    }
    if (!slot) slot = &g_glyphs[hsh % GLYPH_CACHE_SLOTS];
    unsigned char *bitmap = stbtt_GetGlyphBitmapSubpixel(
        &face->info, fscale, fscale, (float)sub / GLYPH_SUBPIXEL, 0.0f, gid, w, h, xoff, yoff);
    size_t bytes = bitmap ? (size_t)*w * (size_t)*h : 0;
    if (g_glyph_bytes + bytes > GLYPH_CACHE_MAX_BYTES) glyph_cache_flush();
    if (slot->bitmap) g_glyph_bytes -= (size_t)slot->w * (size_t)slot->h;
    stbtt_FreeBitmap(slot->bitmap, NULL);
    slot->data = face->data;
    slot->scale = fscale;
    slot->gid = gid;
    slot->sub = sub;
    slot->gen = gen;
    slot->bitmap = bitmap;
    slot->w = *w; slot->h = *h; slot->xoff = *xoff; slot->yoff = *yoff;
    g_glyph_bytes += bytes;
    return bitmap;
}

static void close_ttf_face(TtfFont *font) {
    if (!font) {
        return;
    }
    if (font->data) __atomic_add_fetch(&g_glyph_gen, 1, __ATOMIC_RELAXED);
    text_shape_face_closed(font);
    free(font->data);
    memset(font, 0, sizeof(*font));
}

static void close_ttf_fonts(Runner *r) {
    close_ttf_face(&r->font);
    close_ttf_face(&r->mono_font);
    close_ttf_face(&r->bold_font);
    r->active_font = NULL;
}

static int load_ttf_face(TtfFont *font, const char *path) {
    if (!path || !*path || !file_exists(path)) {
        return 0;
    }
    size_t len = 0;
    unsigned char *data = (unsigned char *)read_file(path, &len);
    if (!data) {
        return 0;
    }
    TtfFont next;
    memset(&next, 0, sizeof(next));
    int offset = stbtt_GetFontOffsetForIndex(data, 0);
    if (offset < 0 || !stbtt_InitFont(&next.info, data, offset)) {
        fprintf(stderr, "font init failed: %s\n", path);
        free(data);
        return 0;
    }
    close_ttf_face(font);
    next.data = data;
    next.len = len;
    next.loaded = 1;
    snprintf(next.path, sizeof(next.path), "%s", path);
    *font = next;
    return 1;
}

/* Symbol-fallback chain, used by every host (it replaced the deleted hosts/android/jni/font.c's).
 * Reads one font path per line from <fonts>/fallback.conf ('#' comments, blank
 * lines ignored; relative names resolve against the fonts dir), else uses the
 * bundled defaults. Built once and shared by every loaded face. */
static TtfFont *g_fallback_chain = NULL;
static int g_fallback_built = 0;

static TtfFont *append_fallback_face(TtfFont ***tailp, const char *path) {
    TtfFont *fb = (TtfFont *)calloc(1, sizeof(TtfFont));
    if (!fb) return NULL;
    if (!load_ttf_face(fb, path)) {
        free(fb);
        return NULL;
    }
    **tailp = fb;
    *tailp = &fb->fallback;
    return fb;
}

/* Script faces our fonts dir lacks, read on first use (TtfFont.lazy): the
 * CJK face is 16MB, and most screens never draw a Thai or Han character. A
 * relative name is looked up in the fonts dir, an absolute one is a system
 * font (Android ships these; elsewhere they are absent and skipped). Before
 * this the chain had no CJK on Android (no fallback.conf there), so a map
 * label like "Unbound Bookstore 格外书店" drew as "Unbound Bookstore ????". */
#define CJK_RANGES 0x2E80, 0x9FFF, 0xAC00, 0xD7AF, 0xF900, 0xFAFF, 0xFE30, 0xFE4F, \
                   0xFF00, 0xFFEF, 0x20000, 0x2FA1F
static const struct { const char *path; uint32_t ranges[12]; } LAZY_FACES[] = {
    {"NotoSansCJKsc-Regular.otf", {CJK_RANGES}},
    {"/system/fonts/NotoSansCJK-Regular.ttc", {CJK_RANGES}},
    {"/system/fonts/NotoSansHebrew-Regular.ttf", {0x0590, 0x05FF, 0xFB1D, 0xFB4F}},
    {"/system/fonts/NotoNaskhArabic-Regular.ttf", {0x0600, 0x06FF, 0x0750, 0x077F, 0x08A0, 0x08FF,
                                                   0xFB50, 0xFDFF, 0xFE70, 0xFEFF}},
    {"/system/fonts/NotoSansArmenian-VF.ttf", {0x0530, 0x058F, 0xFB13, 0xFB17}},
    {"/system/fonts/NotoSansDevanagari-VF.ttf", {0x0900, 0x097F, 0xA8E0, 0xA8FF}},
    {"/system/fonts/NotoSansBengali-VF.ttf", {0x0980, 0x09FF}},
    {"/system/fonts/NotoSansGurmukhi-VF.ttf", {0x0A00, 0x0A7F}},
    {"/system/fonts/NotoSansGujarati-Regular.ttf", {0x0A80, 0x0AFF}},
    {"/system/fonts/NotoSansTamil-VF.ttf", {0x0B80, 0x0BFF}},
    {"/system/fonts/NotoSansTelugu-VF.ttf", {0x0C00, 0x0C7F}},
    {"/system/fonts/NotoSansKannada-VF.ttf", {0x0C80, 0x0CFF}},
    {"/system/fonts/NotoSansMalayalam-VF.ttf", {0x0D00, 0x0D7F}},
    {"/system/fonts/NotoSansSinhala-VF.ttf", {0x0D80, 0x0DFF}},
    {"/system/fonts/NotoSansThai-Regular.ttf", {0x0E00, 0x0E7F}},
    {"/system/fonts/NotoSansLao-Regular.ttf", {0x0E80, 0x0EFF}},
    {"/system/fonts/NotoSansMyanmar-Regular.otf", {0x1000, 0x109F}},
    {"/system/fonts/NotoSansGeorgian-VF.ttf", {0x10A0, 0x10FF, 0x2D00, 0x2D2F}},
    {"/system/fonts/NotoSansEthiopic-VF.ttf", {0x1200, 0x139F}},
    {"/system/fonts/NotoSansCherokee-Regular.ttf", {0x13A0, 0x13FF}},
    {"/system/fonts/NotoSansCanadianAboriginal-Regular.ttf", {0x1400, 0x167F, 0x18B0, 0x18FF}},
    {"/system/fonts/NotoSansKhmer-VF.ttf", {0x1780, 0x17FF}},
};

static const char *path_base(const char *p) {
    const char *b = strrchr(p, '/');
    return b ? b + 1 : p;
}

/* Appends each LAZY_FACES entry whose file exists, unloaded. One face per
 * file name: a fallback.conf that already lists the CJK face (iOS) keeps its
 * eager copy, and the system CJK collection is only the fallback for a fonts
 * dir without NotoSansCJKsc. */
static void append_lazy_faces(TtfFont ***tailp, TtfFont *head, const char *fonts_dir) {
    int have_cjk = 0;
    for (TtfFont *f = head; f; f = f->fallback)
        if (strstr(path_base(f->path), "CJK")) have_cjk = 1;
    for (size_t i = 0; i < sizeof(LAZY_FACES) / sizeof(LAZY_FACES[0]); i++) {
        const char *name = LAZY_FACES[i].path;
        if (strstr(path_base(name), "CJK") && have_cjk) continue;
        char path[512];
        if (*name == '/') snprintf(path, sizeof(path), "%s", name);
        else snprintf(path, sizeof(path), "%s/%s", fonts_dir, name);
        if (!file_exists(path)) continue;
        int dup = 0;
        for (TtfFont *f = head; f; f = f->fallback)
            if (!strcmp(path_base(f->path), path_base(path))) dup = 1;
        if (dup) continue;
        TtfFont *fb = (TtfFont *)calloc(1, sizeof(TtfFont));
        if (!fb) return;
        snprintf(fb->path, sizeof(fb->path), "%s", path);
        fb->lazy = 1;
        memcpy(fb->lazy_ranges, LAZY_FACES[i].ranges, sizeof(fb->lazy_ranges));
        **tailp = fb;
        *tailp = &fb->fallback;
        if (!head) head = fb;
        if (strstr(path_base(name), "CJK")) have_cjk = 1;
    }
}

/* Reads a lazy face the first time a codepoint in its ranges reaches it.
 * Once only: a face that fails to load stays unloaded and is skipped. */
static int lazy_face_wants(TtfFont *f, int cp) {
    if (!f->lazy) return 0;
    for (int i = 0; i + 1 < 12 && f->lazy_ranges[i]; i += 2)
        if ((uint32_t)cp >= f->lazy_ranges[i] && (uint32_t)cp <= f->lazy_ranges[i + 1]) {
            char path[512];
            snprintf(path, sizeof(path), "%s", f->path);
            TtfFont *next = f->fallback;
            if (!load_ttf_face(f, path)) snprintf(f->path, sizeof(f->path), "%s", path);
            f->fallback = next;
            f->lazy = 0;
            return f->loaded;
        }
    return 0;
}

static TtfFont *build_fallback_chain(const char *fonts_dir) {
    if (g_fallback_built) return g_fallback_chain;
    g_fallback_built = 1;
    TtfFont *head = NULL;
    TtfFont **tail = &head;
    int n = 0;
    char conf_path[600];
    snprintf(conf_path, sizeof(conf_path), "%s/fallback.conf", fonts_dir);

    /* The config is optional; check first so read_file does not log a failure
     * for the ordinary case of "no fallback.conf, use the defaults". */
    size_t sz = 0;
    char *conf = file_exists(conf_path) ? read_file(conf_path, &sz) : NULL;
    if (conf && sz > 0) {
        char *p = conf, *end = conf + sz;
        while (p < end) {
            char *nl = (char *)memchr(p, '\n', (size_t)(end - p));
            char *line_end = nl ? nl : end;
            while (p < line_end && (*p == ' ' || *p == '\t' || *p == '\r')) p++;
            char *e = line_end;
            while (e > p && (e[-1] == ' ' || e[-1] == '\t' || e[-1] == '\r')) e--;
            if (e > p && *p != '#') {
                char path[512];
                int len = (int)(e - p);
                if (*p == '/') {
                    if (len < (int)sizeof(path)) { memcpy(path, p, (size_t)len); path[len] = 0; }
                    else path[0] = 0;
                } else {
                    snprintf(path, sizeof(path), "%s/%.*s", fonts_dir, len, p);
                }
                if (path[0] && append_fallback_face(&tail, path)) n++;
            }
            p = nl ? nl + 1 : end;
        }
        free(conf);
        if (n > 0) {
            append_lazy_faces(&tail, head, fonts_dir);
            g_fallback_chain = head;
            return head;
        }
    }

    const char *defaults[] = {
        /* Plain NotoSansSymbols.ttf first: it is the name used in vibe/fonts
         * and testbed/fonts, and it is the only face here that covers U+2691
         * (the flag minesweeper draws). Leaving it out meant a fonts dir with
         * no fallback.conf silently lost glyphs the device renders fine. The
         * -Subsetted names are Android's. */
        "NotoSansSymbols.ttf",
        "NotoSansSymbols2-Regular.ttf",
        "NotoEmoji.ttf",
        "NotoSansSymbols-Regular-Subsetted.ttf",
        "NotoSansSymbols-Regular-Subsetted2.ttf",
        NULL,
    };
    for (int i = 0; defaults[i]; i++) {
        char path[512];
        snprintf(path, sizeof(path), "%s/%s", fonts_dir, defaults[i]);
        append_fallback_face(&tail, path);
    }
    append_lazy_faces(&tail, head, fonts_dir);
    g_fallback_chain = head;
    return head;
}

static int load_joined_ttf_face(TtfFont *font, const char *dir, const char *name) {
    if (!dir || !name) {
        return 0;
    }
    char *path = join_path(dir, name);
    int ok = load_ttf_face(font, path);
    free(path);
    return ok;
}

/* The bold face that goes with the primary: BERRRY_BOLD_FONT when set, else
 * the "-Bold" sibling of a "-Regular" primary (Inter-Regular.ttf ->
 * Inter-Bold.ttf in the same directory). A primary with no such sibling
 * (default.ttf, a Kindle system face) gets no bold, and setFont(n, 'bold')
 * quietly draws the regular face: never a weight from another family. */
static void load_bold_face(Runner *r) {
    const char *env_bold = getenv("BERRRY_BOLD_FONT");
    if (load_ttf_face(&r->bold_font, env_bold)) return;
    if (!r->font.loaded) return;
    const char *suffix = "-Regular.ttf";
    size_t n = strlen(r->font.path), sn = strlen(suffix);
    if (n <= sn || strcmp(r->font.path + n - sn, suffix) != 0) return;
    char path[600];
    snprintf(path, sizeof(path), "%.*s-Bold.ttf", (int)(n - sn), r->font.path);
    load_ttf_face(&r->bold_font, path);
}

void init_ttf_fonts(Runner *r, const Options *opts) {
    const char *env_font = getenv("BERRRY_KINDLE_FONT");
    /* The fonts dir: the host's bundle (opts), the env override, else
     * <module-root>/fonts. Inter, the UI face, is looked for here first. */
    char fonts_dir[600];
    {
        const char *env_dir = getenv("BERRRY_KINDLE_FONTS_DIR");
        if (opts->fonts_dir && *opts->fonts_dir) {
            snprintf(fonts_dir, sizeof(fonts_dir), "%s", opts->fonts_dir);
        } else if (env_dir && *env_dir) {
            snprintf(fonts_dir, sizeof(fonts_dir), "%s", env_dir);
        } else if (r->module_root) {
            snprintf(fonts_dir, sizeof(fonts_dir), "%s/fonts", r->module_root);
        } else {
            snprintf(fonts_dir, sizeof(fonts_dir), "fonts");
        }
    }
    if (!(load_ttf_face(&r->font, opts->font_path) || load_ttf_face(&r->font, env_font) ||
          load_joined_ttf_face(&r->font, fonts_dir, "Inter-Regular.ttf") ||
          load_joined_ttf_face(&r->font, fonts_dir, "default.ttf"))) {
        if (r->module_root) {
            if (!(load_joined_ttf_face(&r->font, r->module_root, "fonts/Inter-Regular.ttf") ||
                  load_joined_ttf_face(&r->font, r->module_root, "fonts/default.ttf") ||
                  load_joined_ttf_face(&r->font, r->module_root, "fonts/Amazon-Ember-Regular.ttf") ||
                  load_joined_ttf_face(&r->font, r->module_root, "default.ttf"))) {
                /* Keep searching the built-in defaults below. */
            }
        }
    }

    if (!r->font.loaded) {
        const char *defaults[] = {
            "/mnt/us/extensions/berrry-os/fonts/Inter-Regular.ttf",
            "/mnt/us/extensions/berrry-os/fonts/default.ttf",
            "/mnt/us/extensions/berrry-os/fonts/Amazon-Ember-Regular.ttf",
            "/usr/java/lib/fonts/Amazon-Ember-Regular.ttf",
            "/usr/java/lib/fonts/Bookerly-Regular.ttf",
            "/usr/java/lib/fonts/KindleBlackboxRegular.ttf",
            "testbed/fonts/Inter-Regular.ttf",
            "testbed/fonts/default.ttf",
            NULL,
        };
        for (int i = 0; defaults[i]; i++) {
            if (load_ttf_face(&r->font, defaults[i])) {
                break;
            }
        }
    }
    r->active_font = r->font.loaded ? &r->font : NULL;
    load_bold_face(r);

    /* Attach the shared symbol chain to the primary face so arrows, checks,
     * stars and suits render instead of falling back to '?'. */
    {
        TtfFont *chain = build_fallback_chain(fonts_dir);
        if (r->font.loaded) r->font.fallback = chain;
        if (r->bold_font.loaded) r->bold_font.fallback = chain;
    }

    const char *env_mono_font = getenv("BERRRY_KINDLE_MONO_FONT");
    if (load_ttf_face(&r->mono_font, env_mono_font)) {
        r->mono_font.fallback = g_fallback_chain;
        return;
    }

    if (opts->fonts_dir &&
        (load_joined_ttf_face(&r->mono_font, opts->fonts_dir, "mono.ttf") ||
         load_joined_ttf_face(&r->mono_font, opts->fonts_dir, "DroidSansMono.ttf") ||
         /* Android's terminal face (vibe/fonts/). */
         load_joined_ttf_face(&r->mono_font, opts->fonts_dir, "Hack-Regular.ttf"))) {
        r->mono_font.fallback = g_fallback_chain;
        return;
    }

    if (r->module_root) {
        if (load_joined_ttf_face(&r->mono_font, r->module_root, "fonts/mono.ttf") ||
            load_joined_ttf_face(&r->mono_font, r->module_root, "fonts/DroidSansMono.ttf") ||
            load_joined_ttf_face(&r->mono_font, r->module_root, "fonts/Cadia-Mono.ttf")) {
            r->mono_font.fallback = g_fallback_chain;
            return;
        }
    }

    const char *mono_defaults[] = {
        "/mnt/us/extensions/berrry-os/fonts/mono.ttf",
        "/mnt/us/extensions/berrry-os/fonts/DroidSansMono.ttf",
        "/mnt/us/extensions/berrry-os/fonts/Cadia-Mono.ttf",
        "/usr/java/lib/fonts/Cadia-Mono.ttf",
        "/usr/java/lib/fonts/Florio-Mono.ttf",
        "/usr/java/lib/fonts/Sunroom-Mono.ttf",
        "/usr/java/lib/fonts/Notewright-Mono.ttf",
        "/usr/java/lib/fonts/Kindle_MonospacedSymbol.ttf",
        "testbed/fonts/DroidSansMono.ttf",
        "testbed/fonts/CutiveMono.ttf",
        NULL,
    };
    for (int i = 0; mono_defaults[i]; i++) {
        if (load_ttf_face(&r->mono_font, mono_defaults[i])) {
            r->mono_font.fallback = g_fallback_chain;
            return;
        }
    }
}

/* E-ink tuning (env.inkTune): how the raster becomes panel gray, plus how dark
 * text edges are. The identity default leaves every byte as before.
 *   text      coverage gamma for glyph edges, > 1 darkens thin text
 *   gamma     curve on the final gray, > 1 darkens midtones
 *   contrast  stretch around mid-gray
 *   color     'luma' (brightness only), 'hue' (each hue pulled toward its own
 *             gray level, so equal-brightness colors differ) or 'pattern'
 *             (each hue gets a texture: stripes, dots, lines)
 *   strength  0..1, how far 'hue'/'pattern' go
 *   dither    ordered dither to `levels` grays (the Kindle panel shows 16)
 * Text applies wherever glyphs are drawn; the rest applies where a host turns
 * the raster into panel gray (raster_to_gray: the Kindle panel, --out-pgm). */
enum { INK_COLOR_LUMA, INK_COLOR_HUE, INK_COLOR_PATTERN };
static struct {
    float text, gamma, contrast, strength;
    int color, dither, levels;
} g_ink = { 1, 1, 1, 1, INK_COLOR_LUMA, 0, 16 };
static unsigned char g_ink_text_lut[256], g_ink_gray_lut[256];
static int g_ink_text_on, g_ink_on;

static void ink_tune_apply(void) {
    for (int i = 0; i < 256; i++) {
        double t = i / 255.0;
        g_ink_text_lut[i] = (unsigned char)lround(255.0 * pow(t, 1.0 / g_ink.text));
        double v = pow(t, g_ink.gamma);
        v = (v - 0.5) * g_ink.contrast + 0.5;
        g_ink_gray_lut[i] = (unsigned char)lround(255.0 * (v < 0 ? 0 : v > 1 ? 1 : v));
    }
    g_ink_text_on = g_ink.text != 1.0f;
    g_ink_on = g_ink.gamma != 1.0f || g_ink.contrast != 1.0f ||
               g_ink.color != INK_COLOR_LUMA || g_ink.dither;
}

/* Hue in sixths (0 red, 1 yellow, 2 green, 3 cyan, 4 blue, 5 magenta). */
static float ink_hue6(int r, int g, int b, int mx, int mn) {
    float d = (float)(mx - mn), h;
    if (mx == r) h = (g - b) / d;
    else if (mx == g) h = 2 + (b - r) / d;
    else h = 4 + (r - g) / d;
    return h < 0 ? h + 6 : h;
}

static int ink_pattern(int sector, int x, int y) {
    switch (sector) {
    case 0: return ((x + y) >> 1) & 1 ? 1 : -1;               /* red: diagonal */
    case 1: return ((x - y) >> 1) & 1 ? 1 : -1;               /* yellow: other diagonal */
    case 2: return (x & 3) == 0 && (y & 3) == 0 ? -2 : 0;     /* green: dots */
    case 3: return (x >> 1) & 1 ? 1 : -1;                     /* cyan: vertical */
    case 4: return (y >> 1) & 1 ? 1 : -1;                     /* blue: horizontal */
    default: return ((x >> 1) ^ (y >> 1)) & 1 ? 1 : -1;       /* magenta: checker */
    }
}

static unsigned char ink_px(uint32_t px, int x, int y) {
    int r = px & 0xff, g = (px >> 8) & 0xff, b = (px >> 16) & 0xff;
    int v;
    if (r == g && g == b) {
        v = r;
    } else {
        v = (r * 299 + g * 587 + b * 114) / 1000;
        int mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        int mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        float sat = (mx - mn) / 255.0f * g_ink.strength, h = ink_hue6(r, g, b, mx, mn);
        if (g_ink.color == INK_COLOR_HUE) {
            /* Target gray per hue, spread so neighbours differ. */
            static const float T[7] = { 80, 225, 165, 200, 40, 120, 80 };
            int i = (int)h;
            float t = T[i] + (T[i + 1] - T[i]) * (h - i);
            v += (int)lroundf((t - v) * sat);
        } else if (g_ink.color == INK_COLOR_PATTERN) {
            int sector = (int)(h + 0.5f) % 6;
            v += (int)lroundf(ink_pattern(sector, x, y) * 56 * sat);
        }
        v = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    v = g_ink_gray_lut[v];
    if (g_ink.dither) {
        static const unsigned char BAYER4[16] = { 0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5 };
        int n = g_ink.levels - 1, scaled = v * n, q = scaled / 255;
        if (q < n && scaled - q * 255 > BAYER4[(y & 3) * 4 + (x & 3)] * 16 + 8) q++;
        v = (q * 255 + n / 2) / n;
    }
    return (unsigned char)v;
}

/* A gray host keeps RGB in the raster too while a hue-aware ink mode needs it;
 * raster_to_gray reduces it at the panel instead of setColor doing it. */
int raster_keeps_color(void) {
    return berrry_engine_host()->raster_color || g_ink.color != INK_COLOR_LUMA;
}

int runner_panel_eink(const Runner *r) {
    /* BERRRY_PANEL_EINK=0|1 overrides the host's panel (vibe-testbed --panel
     * lcd renders the LCD look on the Kindle-host runner). */
    const char *pe = getenv("BERRRY_PANEL_EINK");
    if (pe && *pe) return atoi(pe) != 0;
    int cad = berrry_engine_host()->layer_cadence;
    return cad == LAYER_CADENCE_INK ||
           (cad != LAYER_CADENCE_VSYNC && r->width == 600 && r->height == 800);
}

int runner_paper(const Runner *r) {
    const char *p = getenv("BERRRY_PAPER");
    if (p) return atoi(p) != 0;
    return !runner_panel_eink(r) && raster_keeps_color();
}

static JSValue ink_tune_object(JSContext *ctx) {
    static const char *COLORS[3] = { "luma", "hue", "pattern" };
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "text", JS_NewFloat64(ctx, g_ink.text));
    JS_SetPropertyStr(ctx, o, "gamma", JS_NewFloat64(ctx, g_ink.gamma));
    JS_SetPropertyStr(ctx, o, "contrast", JS_NewFloat64(ctx, g_ink.contrast));
    JS_SetPropertyStr(ctx, o, "color", JS_NewString(ctx, COLORS[g_ink.color]));
    JS_SetPropertyStr(ctx, o, "strength", JS_NewFloat64(ctx, g_ink.strength));
    JS_SetPropertyStr(ctx, o, "dither", JS_NewBool(ctx, g_ink.dither));
    JS_SetPropertyStr(ctx, o, "levels", JS_NewInt32(ctx, g_ink.levels));
    return o;
}

static void ink_tune_num(JSContext *ctx, JSValueConst o, const char *key, float *dst, float lo, float hi) {
    JSValue v = JS_GetPropertyStr(ctx, o, key);
    double d;
    if (JS_IsNumber(v) && JS_ToFloat64(ctx, &d, v) == 0 && isfinite(d)) {
        *dst = (float)(d < lo ? lo : d > hi ? hi : d);
    }
    JS_FreeValue(ctx, v);
}

/* env.inkTune() -> the current settings; env.inkTune({...}) sets the keys it
 * has (see g_ink above) and repaints the whole panel. Process-wide. */
JSValue js_env_ink_tune(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc > 0 && JS_IsObject(argv[0])) {
        JSValueConst o = argv[0];
        float levels = (float)g_ink.levels;
        ink_tune_num(ctx, o, "text", &g_ink.text, 0.25f, 4);
        ink_tune_num(ctx, o, "gamma", &g_ink.gamma, 0.25f, 4);
        ink_tune_num(ctx, o, "contrast", &g_ink.contrast, 0.25f, 4);
        ink_tune_num(ctx, o, "strength", &g_ink.strength, 0, 1);
        ink_tune_num(ctx, o, "levels", &levels, 2, 256);
        g_ink.levels = (int)levels;
        JSValue v = JS_GetPropertyStr(ctx, o, "color");
        const char *c = JS_IsString(v) ? JS_ToCString(ctx, v) : NULL;
        if (c) {
            if (!strcmp(c, "luma")) g_ink.color = INK_COLOR_LUMA;
            else if (!strcmp(c, "hue")) g_ink.color = INK_COLOR_HUE;
            else if (!strcmp(c, "pattern")) g_ink.color = INK_COLOR_PATTERN;
            JS_FreeCString(ctx, c);
        }
        JS_FreeValue(ctx, v);
        v = JS_GetPropertyStr(ctx, o, "dither");
        if (!JS_IsUndefined(v)) g_ink.dither = JS_ToBool(ctx, v);
        JS_FreeValue(ctx, v);
        ink_tune_apply();
        /* The raster may not change (gray stage only): forget what the panel
         * shows so the next diff pushes every pixel through the new stage. */
        Runner *r = runner(ctx);
        if (r->shadow) memset(r->shadow, 0, (size_t)r->width * (size_t)r->height * sizeof(uint32_t));
        mark_dirty_all(r);
        r->pending_render = 1;
    }
    return ink_tune_object(ctx);
}

/* Apply data/ink_tune.json (the tuning app saves it) at startup, if present. */
void ink_tune_load(JSContext *ctx, Runner *r) {
    char *path = resolve_env_fs_path(r, "ink_tune.json", 1);
    FILE *f = path ? fopen(path, "rb") : NULL;
    free(path);
    if (!f) return;
    char buf[1024];
    size_t n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[n] = 0;
    JSValue o = JS_ParseJSON(ctx, buf, n, "ink_tune.json");
    if (JS_IsObject(o)) JS_FreeValue(ctx, js_env_ink_tune(ctx, JS_UNDEFINED, 1, (JSValueConst *)&o));
    else JS_FreeValue(ctx, JS_GetException(ctx));
    JS_FreeValue(ctx, o);
}

int write_pgm(Runner *r, const char *path) {
    if (!path || !*path) {
        return 0;
    }
    FILE *f = fopen(path, "wb");
    if (!f) {
        fprintf(stderr, "write %s failed: %s\n", path, strerror(errno));
        return -1;
    }
    fprintf(f, "P5\n%d %d\n255\n", r->width, r->height);
    unsigned char *row = (unsigned char *)malloc((size_t)r->width);
    for (int y = 0; row && y < r->height; y++) {
        raster_to_gray(r, row, 0, 0, y, r->width, y + 1);
        fwrite(row, 1, (size_t)r->width, f);
    }
    free(row);
    fclose(f);
    return 0;
}

/* The raster as an RGBA PNG (pixels are 0xAABBGGRR, i.e. R,G,B,A bytes). */
int write_png(Runner *r, const char *path) {
    if (!path || !*path) {
        return 0;
    }
    if (!stbi_write_png(path, r->width, r->height, 4, r->base, r->width * 4)) {
        fprintf(stderr, "write %s failed\n", path);
        return -1;
    }
    return 0;
}

/* The raster in color (P6), for checking what an RGB host (iOS) shows. */
int write_ppm(Runner *r, const char *path) {
    if (!path || !*path) {
        return 0;
    }
    FILE *f = fopen(path, "wb");
    if (!f) {
        fprintf(stderr, "write %s failed: %s\n", path, strerror(errno));
        return -1;
    }
    fprintf(f, "P6\n%d %d\n255\n", r->width, r->height);
    unsigned char *row = (unsigned char *)malloc((size_t)r->width * 3);
    for (int y = 0; row && y < r->height; y++) {
        const uint32_t *src = r->base + (size_t)y * (size_t)r->width;
        for (int x = 0; x < r->width; x++) {
            row[x * 3 + 0] = (unsigned char)(src[x] & 0xff);
            row[x * 3 + 1] = (unsigned char)((src[x] >> 8) & 0xff);
            row[x * 3 + 2] = (unsigned char)((src[x] >> 16) & 0xff);
        }
        fwrite(row, 1, (size_t)r->width * 3, f);
    }
    free(row);
    fclose(f);
    return 0;
}

void raster_to_gray(const Runner *r, unsigned char *dst, int dst_stride,
                    int x0, int y0, int x1, int y1) {
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > r->width) x1 = r->width;
    if (y1 > r->height) y1 = r->height;
    for (int y = y0; y < y1; y++) {
        const uint32_t *src = r->base + (size_t)y * (size_t)r->width;
        unsigned char *out = dst + (size_t)(y - y0) * (size_t)dst_stride;
        if (g_ink_on) {
            for (int x = x0; x < x1; x++) out[x - x0] = ink_px(src[x], x, y);
            continue;
        }
        for (int x = x0; x < x1; x++) {
            out[x - x0] = raster_gray(src[x]);
        }
    }
}

int raster_alloc(Runner *r, int w, int h) {
    if (w <= 0 || h <= 0) {
        return -1;
    }
    size_t n = (size_t)w * (size_t)h;
    uint32_t *pixels = (uint32_t *)malloc(n * sizeof(uint32_t));
    uint32_t *shadow = (uint32_t *)malloc(n * sizeof(uint32_t));
    if (!pixels || !shadow) {
        free(pixels);
        free(shadow);
        return -1;
    }
    for (size_t i = 0; i < n; i++) {
        pixels[i] = 0xffffffffu;
        /* The inverse of the current buffer, so the first diff reports
         * everything: the panel shows whatever was there before us. */
        shadow[i] = 0;
    }
    free(r->owned);
    free(r->shadow);
    r->base = r->owned = pixels;
    r->shadow = shadow;
    r->width = w;
    r->height = h;
    return 0;
}

/* Reset the Runner and get a pixel buffer. A host with a real display attaches
 * it in display_open (Kindle: the fb0 mapping plus a RAM backbuffer); anything
 * else gets a white 8-bit fallback_w x fallback_h buffer owned by the engine. */
int open_framebuffer(Runner *r, int fallback_w, int fallback_h) {
    memset(r, 0, sizeof(*r));
    r->fd = -1;
    r->color = 0xff000000u;
    r->line_width = 1;
    ctx_tf_reset(r);
    ctx_style_reset(r);
    r->font_size = 18;
    r->alpha = 1.0;
    r->timer_ms = 0;
    r->terminals = (BerrryTerminal *)calloc(MAX_TERMINALS, sizeof(*r->terminals));
    if (!r->terminals) {
        return -1;
    }
    for (int i = 0; i < MAX_TERMINALS; i++) {
        term_init(&r->terminals[i]);
    }

    const BerrryHost *host = berrry_engine_host();
    int w = fallback_w, h = fallback_h;
    if (host->display_open) {
        int attached = host->display_open(r, fallback_w, fallback_h);
        if (attached < 0) {
            free(r->terminals);
            r->terminals = NULL;
            return -1;
        }
        if (attached > 0) {
            w = r->width;
            h = r->height;
        }
    }
    if (raster_alloc(r, w, h) != 0) {
        if (host->display_close) {
            host->display_close(r);
        }
        free(r->terminals);
        r->terminals = NULL;
        return -1;
    }
    return 0;
}

void close_framebuffer(Runner *r) {
    const BerrryHost *host = berrry_engine_host();
    layers_shutdown(r);
    if (host->display_close) {
        host->display_close(r);
    }
    free(r->owned);
    free(r->shadow);
    r->base = r->owned = NULL;
    r->shadow = NULL;
    close_ttf_fonts(r);
}

static int parse_rgb(const char *s, unsigned int *pr, unsigned int *pg, unsigned int *pb) {
    *pr = *pg = *pb = 0;
    if (!s) {
        return 0;
    }
    while (*s == ' ' || *s == '\t') {
        s++;
    }
    if (s[0] == '#') {
        unsigned int r = 0, g = 0, b = 0;
        if (strlen(s) >= 7 && sscanf(s + 1, "%02x%02x%02x", &r, &g, &b) == 3) {
            *pr = r; *pg = g; *pb = b;
            return 1;
        }
        if (strlen(s) >= 4) {
            int rr = s[1], gg = s[2], bb = s[3];
            r = (unsigned int)((rr >= '0' && rr <= '9') ? rr - '0' : 10 + (rr | 32) - 'a');
            g = (unsigned int)((gg >= '0' && gg <= '9') ? gg - '0' : 10 + (gg | 32) - 'a');
            b = (unsigned int)((bb >= '0' && bb <= '9') ? bb - '0' : 10 + (bb | 32) - 'a');
            *pr = (r * 17) & 0xff; *pg = (g * 17) & 0xff; *pb = (b * 17) & 0xff;
            return 1;
        }
    }
    if (strcasecmp(s, "white") == 0) {
        *pr = *pg = *pb = 0xff;
        return 1;
    }
    return 0;
}

uint32_t color_parse(const char *s) {
    if (!raster_keeps_color()) {
        return raster_pack_gray(color_to_gray(s));
    }
    unsigned int r, g, b;
    parse_rgb(s, &r, &g, &b);
    return raster_pack_rgb((int)r, (int)g, (int)b);
}

int color_to_gray(const char *s) {
    if (!s) {
        return 0x00;
    }
    while (*s == ' ' || *s == '\t') {
        s++;
    }
    if (s[0] == '#') {
        unsigned int r = 0, g = 0, b = 0;
        if (strlen(s) >= 7 && sscanf(s + 1, "%02x%02x%02x", &r, &g, &b) == 3) {
            return (int)((r * 299 + g * 587 + b * 114) / 1000);
        }
        if (strlen(s) >= 4) {
            int rr = s[1], gg = s[2], bb = s[3];
            r = (unsigned int)((rr >= '0' && rr <= '9') ? rr - '0' : 10 + (rr | 32) - 'a');
            g = (unsigned int)((gg >= '0' && gg <= '9') ? gg - '0' : 10 + (gg | 32) - 'a');
            b = (unsigned int)((bb >= '0' && bb <= '9') ? bb - '0' : 10 + (bb | 32) - 'a');
            r = r * 17;
            g = g * 17;
            b = b * 17;
            return (int)((r * 299 + g * 587 + b * 114) / 1000);
        }
    }
    if (strcasecmp(s, "white") == 0) {
        return 0xff;
    }
    if (strcasecmp(s, "black") == 0) {
        return 0x00;
    }
    return 0x00;
}

static int in_clip(Runner *r, int x, int y) {
    if (!r->clip_enabled) {
        return 1;
    }
    return x >= r->clip_x && y >= r->clip_y &&
           x < r->clip_x + r->clip_w && y < r->clip_y + r->clip_h;
}

static int current_alpha_byte(Runner *r, int alpha) {
    if (alpha <= 0 || r->alpha <= 0.0) {
        return 0;
    }
    if (alpha > 255) {
        alpha = 255;
    }
    if (r->alpha >= 1.0) {
        return alpha;
    }
    int out = (int)((double)alpha * r->alpha + 0.5);
    if (out < 0) {
        return 0;
    }
    return out > 255 ? 255 : out;
}

/* ctx.setAlpha taken once per primitive: current_alpha_byte per pixel cost
 * two double compares (x87 on bare metal, 28% of a game frame there).
 * alpha_apply(alpha_scale(r), a) == current_alpha_byte(r, a). */
typedef struct { int mode; double a; } AlphaScale;  /* mode 0: draws nothing, 1: as is, 2: scaled */

static AlphaScale alpha_scale(const Runner *r) {
    AlphaScale s = { r->alpha <= 0.0 ? 0 : r->alpha >= 1.0 ? 1 : 2, r->alpha };
    return s;
}

static inline int alpha_apply(AlphaScale s, int alpha) {
    if (alpha <= 0 || s.mode == 0) return 0;
    if (alpha > 255) alpha = 255;
    if (s.mode == 1) return alpha;
    int out = (int)((double)alpha * s.a + 0.5);
    return out < 0 ? 0 : out > 255 ? 255 : out;
}

static int g_straight_alpha;

/* v / 255 for v <= 65152 (what blend_px feeds it), without a divide; checked
 * against v / 255 for every color, destination and alpha byte. */
static inline uint32_t div255(uint32_t v) {
    return (v + 1 + (v >> 8)) >> 8;
}

int raster_straight_alpha(int on) {
    int prev = g_straight_alpha;
    g_straight_alpha = on ? 1 : 0;
    return prev;
}

/* Over a translucent texture pixel (layers_env.c paint targets): Porter-Duff
 * source-over in straight alpha, so the texture composites later with the
 * edges the text had. */
static uint32_t blend_px_straight(uint32_t dst, uint32_t color, uint32_t a) {
    uint32_t da = dst >> 24;
    uint32_t dw = da * (255u - a) / 255u;   /* destination's surviving weight */
    uint32_t oa = a + dw;
    if (oa == 0) return 0;
    uint32_t r = ((color & 0xff) * a + (dst & 0xff) * dw + oa / 2) / oa;
    uint32_t g = (((color >> 8) & 0xff) * a + ((dst >> 8) & 0xff) * dw + oa / 2) / oa;
    uint32_t b = (((color >> 16) & 0xff) * a + ((dst >> 16) & 0xff) * dw + oa / 2) / oa;
    return (oa << 24) | (b << 16) | (g << 8) | r;
}

/* Per channel, the formula the 8-bit raster used for gray (so a gray color
 * over a gray pixel gives the same byte it always did). */
static uint32_t blend_px(uint32_t dst, uint32_t color, int alpha) {
    if (g_straight_alpha && (dst >> 24) != 0xffu)
        return blend_px_straight(dst, color, (uint32_t)alpha);
    uint32_t a = (uint32_t)alpha, ia = 255u - a;
    uint32_t r = div255((color & 0xff) * a + (dst & 0xff) * ia + 127);
    uint32_t g = div255(((color >> 8) & 0xff) * a + ((dst >> 8) & 0xff) * ia + 127);
    uint32_t b = div255(((color >> 16) & 0xff) * a + ((dst >> 16) & 0xff) * ia + 127);
    return 0xff000000u | (b << 16) | (g << 8) | r;
}

/* One pixel, alpha already scaled by alpha_apply (> 0). */
static inline void plot(Runner *r, int x, int y, uint32_t color, int alpha) {
    if (x < 0 || y < 0 || x >= r->width || y >= r->height || !in_clip(r, x, y)) {
        return;
    }
    uint32_t *px = r->base + (size_t)y * (size_t)r->width + (size_t)x;
    *px = alpha >= 255 ? color : blend_px(*px, color, alpha);
    r->drew_anything = 1;
}

/* Pixels x0 <= x < x1 of row y, clipped once, alpha already scaled (> 0). */
static void hspan(Runner *r, int x0, int x1, int y, uint32_t color, int alpha) {
    if (y < 0 || y >= r->height) return;
    if (r->clip_enabled) {
        if (y < r->clip_y || y >= r->clip_y + r->clip_h) return;
        if (x0 < r->clip_x) x0 = r->clip_x;
        if (x1 > r->clip_x + r->clip_w) x1 = r->clip_x + r->clip_w;
    }
    if (x0 < 0) x0 = 0;
    if (x1 > r->width) x1 = r->width;
    if (x1 <= x0) return;
    uint32_t *row = r->base + (size_t)y * (size_t)r->width;
    if (alpha >= 255) {
        for (int x = x0; x < x1; x++) row[x] = color;
    } else {
        for (int x = x0; x < x1; x++) row[x] = blend_px(row[x], color, alpha);
    }
    r->drew_anything = 1;
}

long dirty_area(const DirtyRect *d) {
    return (long)(d->x1 - d->x0) * (long)(d->y1 - d->y0);
}

void dirty_init(Runner *r) {
    r->dirty_tiles_x = (r->width + DIRTY_TILE - 1) / DIRTY_TILE;
    r->dirty_tiles_y = (r->height + DIRTY_TILE - 1) / DIRTY_TILE;
    if (r->dirty_tiles_x > MAX_DIRTY_TILES_X) r->dirty_tiles_x = MAX_DIRTY_TILES_X;
    if (r->dirty_tiles_y > MAX_DIRTY_TILES_Y) r->dirty_tiles_y = MAX_DIRTY_TILES_Y;
}

void clear_dirty(Runner *r) {
    if (r->dirty_any) {
        memset(r->dirty_tiles, 0, sizeof(r->dirty_tiles));
        r->dirty_any = 0;
    }
}

void mark_dirty_all(Runner *r) {
    memset(r->dirty_tiles, 1, sizeof(r->dirty_tiles));
    r->dirty_any = 1;
}

/* Compare the framebuffer against the last-pushed copy, one tile at a time,
 * and record which tiles differ. memcmp per tile row bails on the first
 * mismatch, so a clean tile costs a scan and a dirty one stops early. */
void diff_shadow(Runner *r) {
    if (!r->shadow) {
        mark_dirty_all(r);
        return;
    }
    /* One memcmp per row over the full width first. Comparing 32-byte tile
     * spans instead meant ~64k tiny memcmp calls per frame, which measured at
     * 675ms on the device -- an order of magnitude worse than the whole-panel
     * refresh it was supposed to avoid. Unchanged rows are the common case and
     * now cost a single wide compare that the libc routine vectorises. */
    size_t width = (size_t)r->width;
    /* A layer-only frame knows the rect it changed: scan just that. */
    int y_lo = 0, y_hi = r->height;
    size_t x_lo = 0, x_hi = width;
    if (r->damage_hint_valid) {
        r->damage_hint_valid = 0;
        int hx0 = r->damage_hint[0] < 0 ? 0 : r->damage_hint[0];
        int hy0 = r->damage_hint[1] < 0 ? 0 : r->damage_hint[1];
        int hx1 = r->damage_hint[2] > r->width ? r->width : r->damage_hint[2];
        int hy1 = r->damage_hint[3] > r->height ? r->height : r->damage_hint[3];
        if (hx1 <= hx0 || hy1 <= hy0) return;
        y_lo = hy0; y_hi = hy1;
        x_lo = (size_t)hx0; x_hi = (size_t)hx1;
    }
    int tx_lo = (int)(x_lo / DIRTY_TILE);
    int tx_hi = (int)((x_hi + DIRTY_TILE - 1) / DIRTY_TILE);
    if (tx_hi > r->dirty_tiles_x) tx_hi = r->dirty_tiles_x;
    for (int yy = y_lo; yy < y_hi; yy++) {
        size_t off = (size_t)yy * width;
        const uint32_t *b = r->base + off;
        const uint32_t *s = r->shadow + off;
        if (memcmp(b + x_lo, s + x_lo, (x_hi - x_lo) * sizeof(uint32_t)) == 0) {
            continue;
        }
        /* Only rows that actually differ pay for column granularity. */
        int ty = yy / DIRTY_TILE;
        if (ty >= r->dirty_tiles_y) break;
        for (int tx = tx_lo; tx < tx_hi; tx++) {
            if (r->dirty_tiles[ty][tx]) {
                continue;
            }
            size_t x0 = (size_t)tx * DIRTY_TILE;
            size_t span = width - x0 < DIRTY_TILE ? width - x0 : DIRTY_TILE;
            if (memcmp(b + x0, s + x0, span * sizeof(uint32_t)) != 0) {
                r->dirty_tiles[ty][tx] = 1;
                r->dirty_any = 1;
            }
        }
    }
}

/* Copy the changed regions from the raster into the mapped framebuffer
 * (converted to the panel's 8-bit gray, at its stride and virtual offsets) and
 * into the shadow, so the next diff compares against what the panel shows. */
void sync_shadow(Runner *r, const DirtyRect *regions, int count) {
    for (int i = 0; i < count; i++) {
        int x0 = regions[i].x0 < 0 ? 0 : regions[i].x0;
        int x1 = regions[i].x1 > r->width ? r->width : regions[i].x1;
        if (x1 <= x0) continue;
        size_t span = (size_t)(x1 - x0);
        for (int yy = regions[i].y0; yy < regions[i].y1 && yy < r->height; yy++) {
            if (yy < 0) continue;
            size_t off = (size_t)yy * (size_t)r->width + (size_t)x0;
            if (r->fb_map && r->bpp == 8) {
                size_t fo = (size_t)(yy + r->yoffset) * (size_t)r->stride + (size_t)(x0 + r->xoffset);
                if (fo + span <= r->map_len) {
                    raster_to_gray(r, r->fb_map + fo, r->stride, x0, yy, x1, yy + 1);
                }
            }
            if (r->shadow) {
                memcpy(r->shadow + off, r->base + off, span * sizeof(uint32_t));
            }
        }
    }
}

/* Coalesce dirty tiles into at most MAX_DIRTY_RECTS rects: take each band of
 * tile rows, span it left to right, then merge bands whose spans overlap. When
 * that still overflows, fold the closest pair until it fits. */
int dirty_regions(Runner *r, DirtyRect *out, int max) {
    int count = 0;
    for (int ty = 0; ty < r->dirty_tiles_y; ty++) {
        int lo = -1, hi = -1;
        for (int tx = 0; tx < r->dirty_tiles_x; tx++) {
            if (!r->dirty_tiles[ty][tx]) continue;
            if (lo < 0) lo = tx;
            hi = tx;
        }
        if (lo < 0) continue;

        int y0 = ty * DIRTY_TILE;
        int y1 = y0 + DIRTY_TILE;
        int x0 = lo * DIRTY_TILE;
        int x1 = (hi + 1) * DIRTY_TILE;
        if (x1 > r->width) x1 = r->width;
        if (y1 > r->height) y1 = r->height;

        /* Extend the previous rect when this row continues it vertically and
         * their horizontal spans overlap -- a paragraph of text stays one rect
         * instead of one rect per line. */
        if (count > 0) {
            DirtyRect *prev = &out[count - 1];
            if (prev->y1 == y0 && x0 < prev->x1 && x1 > prev->x0) {
                if (x0 < prev->x0) prev->x0 = x0;
                if (x1 > prev->x1) prev->x1 = x1;
                prev->y1 = y1;
                continue;
            }
        }
        if (count < max) {
            out[count].x0 = x0;
            out[count].y0 = y0;
            out[count].x1 = x1;
            out[count].y1 = y1;
            count++;
        } else {
            DirtyRect *prev = &out[count - 1];
            if (x0 < prev->x0) prev->x0 = x0;
            if (x1 > prev->x1) prev->x1 = x1;
            prev->y1 = y1;
        }
    }
    return count;
}

/* No per-write dirty tracking anywhere here: nearly every widget opens with a
 * full-screen ctx.clear(), so tracking writes would mark the whole panel
 * dirty every frame; diff_shadow compares against the shadow instead.
 * Loops take the alpha once and call plot()/hspan(); this is for one-offs. */
static void put_pixel(Runner *r, int x, int y, uint32_t color) {
    int alpha = current_alpha_byte(r, 255);
    if (alpha > 0) plot(r, x, y, color, alpha);
}

void fill_rect(Runner *r, int x, int y, int w, int h, uint32_t color) {
    if (w <= 0 || h <= 0) {
        return;
    }
    int x0 = x < 0 ? 0 : x;
    int y0 = y < 0 ? 0 : y;
    int x1 = x + w > r->width ? r->width : x + w;
    int y1 = y + h > r->height ? r->height : y + h;
    if (r->clip_enabled) {
        if (x0 < r->clip_x) x0 = r->clip_x;
        if (y0 < r->clip_y) y0 = r->clip_y;
        if (x1 > r->clip_x + r->clip_w) x1 = r->clip_x + r->clip_w;
        if (y1 > r->clip_y + r->clip_h) y1 = r->clip_y + r->clip_h;
    }
    int alpha = current_alpha_byte(r, 255);
    if (alpha <= 0) {
        return;
    }
    for (int yy = y0; yy < y1; yy++) {
        uint32_t *row = r->base + (size_t)yy * (size_t)r->width;
        if (alpha >= 255) {
            for (int xx = x0; xx < x1; xx++) row[xx] = color;
        } else {
            for (int xx = x0; xx < x1; xx++) row[xx] = blend_px(row[xx], color, alpha);
        }
    }
    r->drew_anything = 1;
}

void fill_round_rect(Runner *r, int x, int y, int w, int h, int radius, uint32_t color) {
    if (w <= 0 || h <= 0) {
        return;
    }
    if (radius <= 0) {
        fill_rect(r, x, y, w, h, color);
        return;
    }
    int max_radius = w < h ? w / 2 : h / 2;
    if (radius > max_radius) {
        radius = max_radius;
    }
    if (radius <= 0) {
        fill_rect(r, x, y, w, h, color);
        return;
    }

    int rr = radius * radius;
    for (int yy = 0; yy < h; yy++) {
        int inset = 0;
        if (yy < radius) {
            int dy = radius - yy - 1;
            inset = radius - (int)(sqrt((double)(rr - dy * dy)) + 0.5);
        } else if (yy >= h - radius) {
            int dy = yy - (h - radius);
            inset = radius - (int)(sqrt((double)(rr - dy * dy)) + 0.5);
        }
        if (inset < 0) {
            inset = 0;
        }
        fill_rect(r, x + inset, y + yy, w - inset * 2, 1, color);
    }
}

void stroke_rect(Runner *r, int x, int y, int w, int h, uint32_t color) {
    int t = r->line_width > 0 ? r->line_width : 1;
    fill_rect(r, x, y, w, t, color);
    fill_rect(r, x, y + h - t, w, t, color);
    fill_rect(r, x, y, t, h, color);
    fill_rect(r, x + w - t, y, t, h, color);
}

/* Lines wider than 1px are a filled quad around the centre line, the same
 * shape the old JavaScriptCore renderer drew, so a diagonal is as thick as a
 * straight line. Stamping a t x t square per Bresenham step made diagonals
 * t*sqrt(2) wide. Ends are butt. Coordinates are on the fillRect grid (integer = pixel
 * corner) and may be fractional, so a V drawn to a half-pixel centre stays
 * symmetric. An odd width is centred on the pixel (x + 0.5), like the 1px
 * Bresenham line and the old t x t stamp, so straight lines of any width
 * cover whole pixels instead of straddling a pixel edge. */
void draw_line_f(Runner *r, double x0, double y0, double x1, double y1, uint32_t color) {
    int t = r->line_width > 0 ? r->line_width : 1;
    if (t > 1 || r->antialias) {
        double o = (t & 1) ? 0.5 : 0.0;
        x0 += o; y0 += o; x1 += o; y1 += o;
        double dx = x1 - x0, dy = y1 - y0;
        double len = sqrt(dx * dx + dy * dy);
        if (len < 0.001) {
            fill_circle(r, (int)x0, (int)y0, t / 2, color);
            return;
        }
        double nx = -dy / len * t * 0.5, ny = dx / len * t * 0.5;
        double quad[8] = {
            x0 + nx, y0 + ny, x1 + nx, y1 + ny,
            x1 - nx, y1 - ny, x0 - nx, y0 - ny
        };
        fill_polygon_f(r, quad, 4, color);
        return;
    }
    draw_line(r, (int)x0, (int)y0, (int)x1, (int)y1, color);
}

/* One-pixel Bresenham; wider (or anti-aliased) lines go through draw_line_f. */
void draw_line(Runner *r, int x0, int y0, int x1, int y1, uint32_t color) {
    int t = r->line_width > 0 ? r->line_width : 1;
    if (t > 1 || r->antialias) {
        draw_line_f(r, x0, y0, x1, y1, color);
        return;
    }
    int dx = abs(x1 - x0);
    int sx = x0 < x1 ? 1 : -1;
    int dy = -abs(y1 - y0);
    int sy = y0 < y1 ? 1 : -1;
    int err = dx + dy;
    int alpha = current_alpha_byte(r, 255);
    if (alpha <= 0) {
        return;
    }
    for (;;) {
        plot(r, x0, y0, color, alpha);
        if (x0 == x1 && y0 == y1) {
            break;
        }
        int e2 = 2 * err;
        if (e2 >= dy) {
            err += dy;
            x0 += sx;
        }
        if (e2 <= dx) {
            err += dx;
            y0 += sy;
        }
    }
}

/* Edge coverage for one pixel at distance d from a centre: 1 inside, 0
 * outside, a linear ramp across the one-pixel band at the edge. */
static double edge_cov(double inside) {
    return inside <= 0.0 ? 0.0 : inside >= 1.0 ? 1.0 : inside;
}

static void blend_cov(Runner *r, int x, int y, uint32_t color, double cov, AlphaScale s) {
    int a = (int)(cov * 255.0 + 0.5);
    if (a > 0) {
        a = alpha_apply(s, a > 255 ? 255 : a);
        if (a > 0) plot(r, x, y, color, a);
    }
}

/* Largest x >= 0 with x*x <= n (n >= 0). */
static int isqrt_floor(int n) {
    int x = (int)sqrt((double)n);
    while (x > 0 && x * x > n) x--;
    while ((x + 1) * (x + 1) <= n) x++;
    return x;
}

/* AA circle rows: the pixels a per-pixel pass would give coverage 1 are one
 * span; only the band outside it is computed pixel by pixel. full(x) is the
 * per-pixel test itself, so the span edge cannot differ from it. */
static int aa_full(int radius, int x, int y) {
    return edge_cov(radius + 0.5 - sqrt((double)(x * x + y * y))) >= 1.0;
}

static int aa_full_width(int radius, int y) {
    double rr = (radius - 0.5) * (radius - 0.5) - (double)y * y;
    int x = rr >= 0.0 ? (int)sqrt(rr) : -1;
    while (x >= 0 && !aa_full(radius, x, y)) x--;
    while (aa_full(radius, x + 1, y)) x++;
    return x;   /* -1: no full pixel in this row */
}

void fill_circle(Runner *r, int cx, int cy, int radius, uint32_t color) {
    if (radius <= 0) {
        return;
    }
    AlphaScale s = alpha_scale(r);
    int alpha = alpha_apply(s, 255);
    if (alpha <= 0) {
        return;
    }
    if (r->antialias) {
        for (int y = -radius - 1; y <= radius + 1; y++) {
            if (cy + y < 0 || cy + y >= r->height) continue;
            int xf = aa_full_width(radius, y);
            if (xf >= 0) hspan(r, cx - xf, cx + xf + 1, cy + y, color, alpha);
            for (int x = xf + 1; x <= radius + 1; x++) {
                double cov = edge_cov(radius + 0.5 - sqrt((double)(x * x + y * y)));
                blend_cov(r, cx + x, cy + y, color, cov, s);
                if (x) blend_cov(r, cx - x, cy + y, color, cov, s);
            }
        }
        return;
    }
    /* Inside = centre within radius + 0.5, where the AA path puts its 50%
     * edge: (r + 0.5)^2 = r^2 + r + 0.25, and squares are integers. Testing
     * against r^2 kept only the single pixel at exactly r on each axis, a
     * one-pixel nub at 12, 3, 6 and 9 o'clock. */
    int rr = radius * radius + radius;
    for (int y = -radius; y <= radius; y++) {
        int xm = isqrt_floor(rr - y * y);
        hspan(r, cx - xm, cx + xm + 1, cy + y, color, alpha);
    }
}

void draw_circle(Runner *r, int cx, int cy, int radius, uint32_t color) {
    if (radius <= 0) {
        return;
    }
    int t = r->line_width > 0 ? r->line_width : 1;
    AlphaScale s = alpha_scale(r);
    int alpha = alpha_apply(s, 255);
    if (alpha <= 0) {
        return;
    }
    if (r->antialias) {
        double in_r = (double)(radius - t);
        for (int y = -radius - 1; y <= radius + 1; y++) {
            if (cy + y < 0 || cy + y >= r->height) continue;
            /* Skip the hole: pixels there have d <= in_r - 0.5, so the inner
             * factor is 0. hole = largest x with that (checked per pixel). */
            int hole = -1;
            if (in_r > 0.5) {
                double hh = (in_r - 0.5) * (in_r - 0.5) - (double)y * y;
                if (hh >= 0.0) {
                    hole = (int)sqrt(hh);
                    while (hole >= 0 && sqrt((double)(hole * hole + y * y)) - in_r + 0.5 > 0.0) hole--;
                    while (sqrt((double)((hole + 1) * (hole + 1) + y * y)) - in_r + 0.5 <= 0.0) hole++;
                }
            }
            for (int x = hole + 1; x <= radius + 1; x++) {
                double d = sqrt((double)(x * x + y * y));
                double cov = edge_cov(radius + 0.5 - d) * edge_cov(d - in_r + 0.5);
                blend_cov(r, cx + x, cy + y, color, cov, s);
                if (x) blend_cov(r, cx - x, cy + y, color, cov, s);
            }
        }
        return;
    }
    int outer = radius * radius + radius;  /* same edge as fill_circle */
    int inner_r = radius - t;
    int inner = inner_r > 0 ? inner_r * inner_r : 0;
    for (int y = -radius; y <= radius; y++) {
        int xo = isqrt_floor(outer - y * y);
        /* Excluded: x*x + y*y < inner, i.e. |x| <= xi. */
        int xi = inner - 1 - y * y >= 0 ? isqrt_floor(inner - 1 - y * y) : -1;
        if (xi >= xo) continue;
        if (xi < 0) {
            hspan(r, cx - xo, cx + xo + 1, cy + y, color, alpha);
            continue;
        }
        hspan(r, cx - xo, cx - xi, cy + y, color, alpha);
        hspan(r, cx + xi + 1, cx + xo + 1, cy + y, color, alpha);
    }
}

/* Anti-aliased even-odd polygon fill: four sub-scanlines per pixel row, each
 * span adding exact fractional horizontal coverage, then one blend per
 * pixel. Same grid as fillRect: integer coordinates are pixel corners. */
#define AA_SUB 4
static void cov_span(float *cov, int w, double a, double b, float weight) {
    if (a < 0.0) a = 0.0;
    if (b > (double)w) b = (double)w;
    if (b <= a) return;
    int ia = (int)a, ib = (int)b;
    if (ia == ib) {
        cov[ia] += (float)(b - a) * weight;
        return;
    }
    cov[ia] += (float)(ia + 1 - a) * weight;
    for (int k = ia + 1; k < ib; k++) cov[k] += weight;
    if (ib < w) cov[ib] += (float)(b - ib) * weight;
}

static void fill_polygon_aa(Runner *r, const double *pts, int n, uint32_t color) {
    double minx = pts[0], maxx = pts[0], miny = pts[1], maxy = pts[1];
    for (int i = 1; i < n; i++) {
        double x = pts[i * 2], y = pts[i * 2 + 1];
        if (x < minx) minx = x;
        if (x > maxx) maxx = x;
        if (y < miny) miny = y;
        if (y > maxy) maxy = y;
    }
    int ix0 = ifloor(minx), ix1 = iceil(maxx);
    int iy0 = ifloor(miny), iy1 = iceil(maxy);
    if (ix0 < 0) ix0 = 0;
    if (iy0 < 0) iy0 = 0;
    if (ix1 > r->width) ix1 = r->width;
    if (iy1 > r->height) iy1 = r->height;
    int w = ix1 - ix0;
    if (w <= 0 || iy1 <= iy0) return;
    AlphaScale as = alpha_scale(r);
    if (as.mode == 0) return;
    float *cov = (float *)malloc((size_t)w * sizeof(float));
    double *nodes = (double *)malloc((size_t)n * sizeof(double));
    if (!cov || !nodes) {
        free(cov);
        free(nodes);
        return;
    }
    for (int py = iy0; py < iy1; py++) {
        memset(cov, 0, (size_t)w * sizeof(float));
        for (int sub = 0; sub < AA_SUB; sub++) {
            double sy = py + (sub + 0.5) / AA_SUB;
            int count = 0;
            for (int i = 0, j = n - 1; i < n; j = i++) {
                double yi = pts[i * 2 + 1], yj = pts[j * 2 + 1];
                if ((yi <= sy && yj > sy) || (yj <= sy && yi > sy)) {
                    double xi = pts[i * 2], xj = pts[j * 2];
                    nodes[count++] = xi + (sy - yi) * (xj - xi) / (yj - yi);
                }
            }
            for (int i = 1; i < count; i++) {
                double v = nodes[i];
                int k = i - 1;
                while (k >= 0 && nodes[k] > v) {
                    nodes[k + 1] = nodes[k];
                    k--;
                }
                nodes[k + 1] = v;
            }
            for (int i = 0; i + 1 < count; i += 2) {
                cov_span(cov, w, nodes[i] - ix0, nodes[i + 1] - ix0, 1.0f / AA_SUB);
            }
        }
        for (int x = 0; x < w; x++) {
            if (cov[x] > 0.0f) blend_cov(r, ix0 + x, py, color, cov[x], as);
        }
    }
    free(cov);
    free(nodes);
}

/* Aliased fill with fractional vertices: crossings are computed in double
 * and rounded to the nearest pixel. Truncating each vertex and crossing toward
 * zero (what an int polygon gets) left one-pixel spurs where neighbouring
 * rows, or the quads of a segmented arc, rounded different ways. */
static void fill_polygon_round(Runner *r, const double *pts, int n, uint32_t color) {
    double miny = pts[1], maxy = pts[1];
    for (int i = 1; i < n; i++) {
        double y = pts[i * 2 + 1];
        if (y < miny) miny = y;
        if (y > maxy) maxy = y;
    }
    int y0 = iceil(miny - 0.5), y1 = ifloor(maxy - 0.5);
    if (y0 < 0) y0 = 0;
    if (y1 >= r->height) y1 = r->height - 1;
    double *nodes = (double *)malloc((size_t)n * sizeof(double));
    if (!nodes) {
        return;
    }
    for (int y = y0; y <= y1; y++) {
        double sy = y + 0.5;   /* sample at the pixel row's centre */
        int count = 0;
        for (int i = 0, j = n - 1; i < n; j = i++) {
            double yi = pts[i * 2 + 1], yj = pts[j * 2 + 1];
            if ((yi <= sy && yj > sy) || (yj <= sy && yi > sy)) {
                double xi = pts[i * 2], xj = pts[j * 2];
                nodes[count++] = xi + (sy - yi) * (xj - xi) / (yj - yi);
            }
        }
        for (int i = 1; i < count; i++) {
            double v = nodes[i];
            int k = i - 1;
            while (k >= 0 && nodes[k] > v) {
                nodes[k + 1] = nodes[k];
                k--;
            }
            nodes[k + 1] = v;
        }
        /* Pixels whose centres fall inside the span. */
        for (int i = 0; i + 1 < count; i += 2) {
            int xa = iceil(nodes[i] - 0.5), xb = iceil(nodes[i + 1] - 0.5);
            if (xb > xa) fill_rect(r, xa, y, xb - xa, 1, color);
        }
    }
    free(nodes);
}

/* Polygon with fractional vertices: anti-aliased when the host turned it on,
 * otherwise sampled at pixel centres with rounding (see above). */
void fill_polygon_f(Runner *r, const double *pts, int n, uint32_t color) {
    if (n < 3) {
        return;
    }
    if (r->antialias) {
        /* Past a few edges the active-edge filler wins: this one tests
         * every edge on every sub-scanline (a bay's shoreline is thousands
         * of edges over thousands of rows). Same samples, same coverage. */
        if (n > 8) {
            int start = 0;
            fill_contours(r, pts, &start, 1, n, 1, color);
        } else {
            fill_polygon_aa(r, pts, n, color);
        }
    } else if (n > 8) {
        int start = 0;
        fill_contours(r, pts, &start, 1, n, 1, color);
    } else {
        fill_polygon_round(r, pts, n, color);
    }
}

/* ---- round strokes: a union of capsules -------------------------------------
 * A polyline with round joins and caps is exactly the set of points within
 * half the width of one of its segments. Each segment writes its coverage
 * into a byte mask (keeping the largest per pixel), rows remember the span
 * they touched, and one pass blends the mask and clears it. Work follows the
 * pixels the stroke covers, not its bounding box (a road across the map), and
 * no pixel blends twice where segments meet. Anti-aliased: coverage is
 * hw + 0.5 - distance, clamped; aliased: pixel centres within hw. */
static uint8_t *g_rmask;
static int *g_rmin, *g_rmax;
static size_t g_rmask_size;
static int g_rrows;

static int rmask_reserve(int w, int h) {
    size_t need = (size_t)w * (size_t)h;
    if (need > g_rmask_size) {
        uint8_t *m = (uint8_t *)calloc(need, 1);
        if (!m) return 0;
        free(g_rmask);
        g_rmask = m;
        g_rmask_size = need;
    }
    if (h > g_rrows) {
        int *a = (int *)malloc((size_t)h * sizeof(int)), *b = (int *)malloc((size_t)h * sizeof(int));
        if (!a || !b) { free(a); free(b); return 0; }
        for (int i = 0; i < h; i++) { a[i] = INT_MAX; b[i] = INT_MIN; }
        free(g_rmin); free(g_rmax);
        g_rmin = a; g_rmax = b; g_rrows = h;
    }
    return 1;
}

/* x interval where the line y = yc meets the capsule of segment a-b with
 * radius R. Returns 0 when it misses. */
static int capsule_row(double ax, double ay, double bx, double by, double nx, double ny,
                       double R, double yc, double *xl, double *xr) {
    double lo = 1e300, hi = -1e300, dy;
    dy = yc - ay;
    if (dy * dy <= R * R) { double h = sqrt(R * R - dy * dy); if (ax - h < lo) lo = ax - h; if (ax + h > hi) hi = ax + h; }
    dy = yc - by;
    if (dy * dy <= R * R) { double h = sqrt(R * R - dy * dy); if (bx - h < lo) lo = bx - h; if (bx + h > hi) hi = bx + h; }
    /* The slab: corners a+Rn, b+Rn, b-Rn, a-Rn. */
    double q[8] = { ax + nx * R, ay + ny * R, bx + nx * R, by + ny * R,
                    bx - nx * R, by - ny * R, ax - nx * R, ay - ny * R };
    for (int i = 0; i < 4; i++) {
        int j = (i + 1) & 3;
        double y0 = q[i * 2 + 1], y1 = q[j * 2 + 1];
        if ((y0 <= yc && y1 >= yc) || (y1 <= yc && y0 >= yc)) {
            double x;
            if (y1 == y0) {
                x = q[i * 2];
                if (x < lo) lo = x;
                if (x > hi) hi = x;
                x = q[j * 2];
            } else {
                x = q[i * 2] + (yc - y0) * (q[j * 2] - q[i * 2]) / (y1 - y0);
            }
            if (x < lo) lo = x;
            if (x > hi) hi = x;
        }
    }
    if (hi < lo) return 0;
    *xl = lo; *xr = hi;
    return 1;
}

void stroke_round_poly(Runner *r, const double *in, int n, int closed, uint32_t color) {
    if (n < 1) return;
    AlphaScale as = alpha_scale(r);
    if (as.mode == 0) return;
    int t = r->line_width > 0 ? r->line_width : 1;
    double hw = t * 0.5, bias = (t & 1) ? 0.5 : 0.0;
    int aa = r->antialias;
    double R = aa ? hw + 0.5 : hw;       /* reach of any coverage */
    double Ri = aa ? hw - 0.5 : hw;      /* full coverage inside this */
    int cx0 = 0, cy0 = 0, cx1 = r->width, cy1 = r->height;
    if (r->clip_enabled) {
        if (r->clip_x > cx0) cx0 = r->clip_x;
        if (r->clip_y > cy0) cy0 = r->clip_y;
        if (r->clip_x + r->clip_w < cx1) cx1 = r->clip_x + r->clip_w;
        if (r->clip_y + r->clip_h < cy1) cy1 = r->clip_y + r->clip_h;
    }
    if (cx1 <= cx0 || cy1 <= cy0) return;
    if (!rmask_reserve(r->width, r->height)) return;
    int W = r->width, ty0 = INT_MAX, ty1 = INT_MIN;
    int segs = closed && n > 2 ? n : n - 1;
    if (segs < 1) segs = 1;   /* one point: a disc */
    for (int s = 0; s < segs; s++) {
        int i = s, j = n == 1 ? 0 : (s + 1) % n;
        double ax = in[i * 2] + bias, ay = in[i * 2 + 1] + bias, bx = in[j * 2] + bias, by = in[j * 2 + 1] + bias;
        if (!isfinite(ax) || !isfinite(ay) || !isfinite(bx) || !isfinite(by)) continue;
        double dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy, len = sqrt(len2);
        double nx = len > 1e-12 ? -dy / len : 0.0, ny = len > 1e-12 ? dx / len : 0.0;
        double ymin = (ay < by ? ay : by) - R, ymax = (ay > by ? ay : by) + R;
        /* Rows whose centre (py + 0.5) is within reach. */
        int py0 = iceil(ymin - 0.5), py1 = ifloor(ymax - 0.5);
        if (py0 < cy0) py0 = cy0;
        if (py1 > cy1 - 1) py1 = cy1 - 1;
        for (int py = py0; py <= py1; py++) {
            double yc = py + 0.5, xl, xr;
            if (!capsule_row(ax, ay, bx, by, nx, ny, R, yc, &xl, &xr)) continue;
            int px0 = iceil(xl - 0.5), px1 = ifloor(xr - 0.5);
            if (px0 < cx0) px0 = cx0;
            if (px1 > cx1 - 1) px1 = cx1 - 1;
            if (px1 < px0) continue;
            int il = px1 + 1, ir = px1;   /* full-coverage pixels: none yet */
            if (Ri > 0) {
                double fl, fr;
                if (capsule_row(ax, ay, bx, by, nx, ny, Ri, yc, &fl, &fr)) {
                    il = iceil(fl - 0.5); ir = ifloor(fr - 0.5);
                    if (il < px0) il = px0;
                    if (ir > px1) ir = px1;
                }
            }
            uint8_t *row = g_rmask + (size_t)py * (size_t)W;
            if (!aa) {
                for (int x = px0; x <= px1; x++) row[x] = 255;
            } else {
                for (int x = px0; x <= px1; x++) {
                    if (x >= il && x <= ir) { row[x] = 255; continue; }
                    if (row[x] == 255) continue;
                    double ux = x + 0.5 - ax, uy = yc - ay, tt = len2 > 1e-12 ? (ux * dx + uy * dy) / len2 : 0.0;
                    if (tt < 0) tt = 0; else if (tt > 1) tt = 1;
                    double ex = ux - tt * dx, ey = uy - tt * dy;
                    double cov = hw + 0.5 - sqrt(ex * ex + ey * ey);
                    if (cov <= 0) continue;
                    int a = cov >= 1.0 ? 255 : (int)(cov * 255.0 + 0.5);
                    if (a > row[x]) row[x] = (uint8_t)a;
                }
            }
            if (px0 < g_rmin[py]) g_rmin[py] = px0;
            if (px1 > g_rmax[py]) g_rmax[py] = px1;
            if (py < ty0) ty0 = py;
            if (py > ty1) ty1 = py;
        }
    }
    for (int y = ty0; y <= ty1; y++) {
        int x0 = g_rmin[y], x1 = g_rmax[y];
        if (x0 > x1) continue;
        uint8_t *m = g_rmask + (size_t)y * (size_t)W;
        uint32_t *px = r->base + (size_t)y * (size_t)W;
        for (int x = x0; x <= x1; x++) {
            int c = m[x];
            if (!c) continue;
            m[x] = 0;
            int a = alpha_apply(as, c);
            if (a <= 0) continue;
            px[x] = a >= 255 ? color : blend_px(px[x], color, a);
        }
        g_rmin[y] = INT_MAX; g_rmax[y] = INT_MIN;
        r->drew_anything = 1;
    }
}

void fill_polygon(Runner *r, int *pts, int n, uint32_t color) {
    if (n < 3) {
        return;
    }
    int min_y = pts[1], max_y = pts[1];
    for (int i = 1; i < n; i++) {
        int y = pts[i * 2 + 1];
        if (y < min_y) min_y = y;
        if (y > max_y) max_y = y;
    }
    if (min_y < 0) min_y = 0;
    if (max_y >= r->height) max_y = r->height - 1;
    int *nodes = (int *)malloc((size_t)n * sizeof(int));
    if (!nodes) {
        return;
    }
    for (int y = min_y; y <= max_y; y++) {
        int count = 0;
        int j = n - 1;
        for (int i = 0; i < n; i++) {
            int yi = pts[i * 2 + 1];
            int yj = pts[j * 2 + 1];
            int xi = pts[i * 2];
            int xj = pts[j * 2];
            if ((yi < y && yj >= y) || (yj < y && yi >= y)) {
                nodes[count++] = xi + (y - yi) * (xj - xi) / ((yj - yi) ? (yj - yi) : 1);
            }
            j = i;
        }
        for (int i = 1; i < count; i++) {
            int v = nodes[i];
            int k = i - 1;
            while (k >= 0 && nodes[k] > v) {
                nodes[k + 1] = nodes[k];
                k--;
            }
            nodes[k + 1] = v;
        }
        for (int i = 0; i + 1 < count; i += 2) {
            fill_rect(r, nodes[i], y, nodes[i + 1] - nodes[i] + 1, 1, color);
        }
    }
    free(nodes);
}

void blend_pixel(Runner *r, int x, int y, uint32_t color, int alpha) {
    alpha = current_alpha_byte(r, alpha);
    if (alpha <= 0 || x < 0 || y < 0 || x >= r->width || y >= r->height || !in_clip(r, x, y)) {
        return;
    }
    uint32_t *px = r->base + (size_t)y * (size_t)r->width + (size_t)x;
    *px = alpha >= 255 ? color : blend_px(*px, color, alpha);
    r->drew_anything = 1;
}

/* blend_pixel over a coverage bitmap, with the screen and clip bounds taken
 * once per glyph instead of once per pixel. */
static void blend_glyph(Runner *r, int gx, int gy, const unsigned char *bitmap, int w, int h,
                        uint32_t color) {
    int x0 = gx < 0 ? 0 : gx, y0 = gy < 0 ? 0 : gy;
    int x1 = gx + w > r->width ? r->width : gx + w;
    int y1 = gy + h > r->height ? r->height : gy + h;
    if (r->clip_enabled) {
        if (x0 < r->clip_x) x0 = r->clip_x;
        if (y0 < r->clip_y) y0 = r->clip_y;
        if (x1 > r->clip_x + r->clip_w) x1 = r->clip_x + r->clip_w;
        if (y1 > r->clip_y + r->clip_h) y1 = r->clip_y + r->clip_h;
    }
    if (x0 >= x1 || y0 >= y1) {
        return;
    }
    int drew = 0;
    for (int y = y0; y < y1; y++) {
        const unsigned char *src = bitmap + (size_t)(y - gy) * w - gx;
        uint32_t *row = r->base + (size_t)y * (size_t)r->width;
        for (int x = x0; x < x1; x++) {
            if (!src[x]) continue;
            int alpha = current_alpha_byte(r, g_ink_text_on ? g_ink_text_lut[src[x]] : src[x]);
            if (alpha <= 0) continue;
            row[x] = alpha >= 255 ? color : blend_px(row[x], color, alpha);
            drew = 1;
        }
    }
    if (drew) r->drew_anything = 1;
}

static TtfFont *current_ttf_font(Runner *r) {
    if (r->active_font && r->active_font->loaded) {
        return r->active_font;
    }
    if (r->font.loaded) {
        return &r->font;
    }
    return NULL;
}

static float ttf_scale(Runner *r, TtfFont *font) {
    if (!font || !font->loaded) {
        return 0.0f;
    }
    return stbtt_ScaleForPixelHeight(&font->info, (float)r->font_size);
}

/* The size is the primary face's line height (ascent - descent = font_size).
 * A fallback face is drawn at the primary's em size, not at its own line
 * height: those differ by font (Noto Sans Symbols' em is 0.49 of its line
 * height, Inter's 0.83), so scaling each face to the line height drew a ✓ next
 * to Inter at 59% of its size. Each face has its own unitsPerEm. */
float ttf_face_scale(TtfFont *primary, TtfFont *face, float primary_scale) {
    if (face == primary) {
        return primary_scale;
    }
    return primary_scale * stbtt_ScaleForMappingEmToPixels(&face->info, 1.0f) /
           stbtt_ScaleForMappingEmToPixels(&primary->info, 1.0f);
}

/* Which face in the chain can draw cp: the primary if it has the glyph, else
 * the first fallback that does. NULL when nothing in the chain covers it. */
TtfFont *ttf_face_for(TtfFont *font, int cp) {
    for (TtfFont *f = font; f; f = f->fallback) {
        if ((f->loaded || lazy_face_wants(f, cp)) && stbtt_FindGlyphIndex(&f->info, cp) != 0) {
            return f;
        }
    }
    return NULL;
}

/* Resolve a codepoint to (face, codepoint). Falls back to '?' in the primary
 * face only when no face in the chain has the glyph. */
TtfFont *ttf_resolve(TtfFont *font, int cp, int *out_cp) {
    *out_cp = 0;
    if (cp < 32) {
        return NULL;
    }
    TtfFont *face = ttf_face_for(font, cp);
    if (face) {
        *out_cp = cp;
        return face;
    }
    if (stbtt_FindGlyphIndex(&font->info, '?') != 0) {
        *out_cp = '?';
        return font;
    }
    *out_cp = cp;
    return font;
}

static int ttf_text_width(Runner *r, const char *s) {
    TtfFont *font = current_ttf_font(r);
    float scale = ttf_scale(r, font);
    if (!scale || !s) {
        return 0;
    }
    const ShapedText *t = text_shape(font, scale, s);
    return t ? (int)(t->width + 0.5f) : 0;
}

/* Where a laid-out glyph lands with the text's pen origin at whole pixel x:
 * the pixel its bitmap origin sits on and the phase it is rasterized at. A
 * shaped layout rounds the pen to the nearest quarter pixel; the legacy one
 * truncates to a whole pixel, as the per-codepoint walk always did. */
static void glyph_place(const ShapedText *t, const ShapedGlyph *g, int x, int *ix, int *sub) {
    float px = (float)x + g->x;
    if (!t->subpixel) {
        *ix = (int)px;
        *sub = 0;
        return;
    }
    float fl = floorf(px);
    int q = (int)((px - fl) * GLYPH_SUBPIXEL + 0.5f);
    *ix = (int)fl;
    if (q >= GLYPH_SUBPIXEL) {
        q = 0;
        (*ix)++;
    }
    *sub = q;
}

static int ttf_text_height(Runner *r) {
    TtfFont *font = current_ttf_font(r);
    float scale = ttf_scale(r, font);
    if (!scale) {
        return 0;
    }
    int ascent = 0, descent = 0, line_gap = 0;
    stbtt_GetFontVMetrics(&font->info, &ascent, &descent, &line_gap);
    int h = (int)(((float)(ascent - descent) * scale) + 0.5f);
    return h > 0 ? h : r->font_size;
}

static void ttf_draw_text(Runner *r, int x, int y, const char *s, uint32_t color) {
    TtfFont *font = current_ttf_font(r);
    float scale = ttf_scale(r, font);
    if (!scale || !s) {
        return;
    }
    int ascent = 0, descent = 0, line_gap = 0;
    stbtt_GetFontVMetrics(&font->info, &ascent, &descent, &line_gap);
    int baseline = y + (int)((float)ascent * scale);
    const ShapedText *t = text_shape(font, scale, s);
    if (!t) {
        return;
    }
    for (int i = 0; i < t->count; i++) {
        const ShapedGlyph *g = &t->glyphs[i];
        int gx = 0, sub = 0;
        glyph_place(t, g, x, &gx, &sub);
        int w = 0, h = 0, xoff = 0, yoff = 0;
        const unsigned char *bitmap = glyph_bitmap(g->face, g->scale, g->gid, sub, &w, &h, &xoff, &yoff);
        if (bitmap) {
            blend_glyph(r, gx + xoff, baseline + (int)lroundf(g->y) + yoff, bitmap, w, h, color);
        }
    }
}

static const char *glyph_for(char ch) {
    if (ch >= 'a' && ch <= 'z') {
        ch = (char)(ch - 32);
    }
    switch (ch) {
    case '0': return "01110100011001110101110011000101110";
    case '1': return "00100011000010000100001000010001110";
    case '2': return "01110100010000100010001000100011111";
    case '3': return "11110000010000101110000010000111110";
    case '4': return "00010001100101010010111110001000010";
    case '5': return "11111100001111000001000011000101110";
    case '6': return "00110010001000011110100011000101110";
    case '7': return "11111000010001000100010001000010000";
    case '8': return "01110100011000101110100011000101110";
    case '9': return "01110100011000101111000010001001100";
    case 'A': return "01110100011000111111100011000110001";
    case 'B': return "11110100011000111110100011000111110";
    case 'C': return "01110100011000010000100001000101110";
    case 'D': return "11110100011000110001100011000111110";
    case 'E': return "11111100001000011110100001000011111";
    case 'F': return "11111100001000011110100001000010000";
    case 'G': return "01110100011000010111100011000101111";
    case 'H': return "10001100011000111111100011000110001";
    case 'I': return "01110001000010000100001000010001110";
    case 'J': return "00111000010000100001000011000101110";
    case 'K': return "10001100101010011000101001001010001";
    case 'L': return "10000100001000010000100001000011111";
    case 'M': return "10001110111010110101100011000110001";
    case 'N': return "10001110011010110011100011000110001";
    case 'O': return "01110100011000110001100011000101110";
    case 'P': return "11110100011000111110100001000010000";
    case 'Q': return "01110100011000110001101011001001101";
    case 'R': return "11110100011000111110101001001010001";
    case 'S': return "01111100001000001110000010000111110";
    case 'T': return "11111001000010000100001000010000100";
    case 'U': return "10001100011000110001100011000101110";
    case 'V': return "10001100011000110001100010101000100";
    case 'W': return "10001100011000110101101011010101010";
    case 'X': return "10001100010101000100010101000110001";
    case 'Y': return "10001100010101000100001000010000100";
    case 'Z': return "11111000010001000100010001000011111";
    case ':': return "00000001000010000000001000010000000";
    case ',': return "00000000000000000000001100001000100";
    case '.': return "00000000000000000000000000011000110";
    case '-': return "00000000000000011111000000000000000";
    case '_': return "00000000000000000000000000000011111";
    case '/': return "00001000010001000100010001000010000";
    case '+': return "00000001000010011111001000010000000";
    case '[': return "01110010000100001000010000100001110";
    case ']': return "01110000100001000010000100001001110";
    case '(': return "00010001000100001000010000010000010";
    case ')': return "01000001000001000010000100010001000";
    case '%': return "11001010010001000100010001001010011";
    case '!': return "00100001000010000100001000000000100";
    case '?': return "01110100010000100010001000000000100";
    default: return NULL;
    }
}

static int glyph_scale(Runner *r) {
    int scale = r->font_size / 7;
    return scale > 0 ? scale : 1;
}

int text_width(Runner *r, const char *s) {
    if (current_ttf_font(r)) {
        return ttf_text_width(r, s);
    }
    int scale = glyph_scale(r);
    int w = 0;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        if (*p == ' ') {
            w += 3 * scale;
        } else {
            w += 6 * scale;
        }
    }
    return w > 0 ? w - scale : 0;
}

int text_height(Runner *r) {
    if (current_ttf_font(r)) {
        return ttf_text_height(r);
    }
    return 7 * glyph_scale(r);
}

void draw_text(Runner *r, int x, int y, const char *s, uint32_t color) {
    if (current_ttf_font(r)) {
        ttf_draw_text(r, x, y, s, color);
        return;
    }
    int scale = glyph_scale(r);
    int cx = x;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        if (*p == ' ') {
            cx += 3 * scale;
            continue;
        }
        const char *g = glyph_for((char)*p);
        if (g) {
            for (int row = 0; row < 7; row++) {
                for (int col = 0; col < 5; col++) {
                    if (g[row * 5 + col] == '1') {
                        fill_rect(r, cx + col * scale, y + row * scale, scale, scale, color);
                    }
                }
            }
        }
        cx += 6 * scale;
    }
}

/* Pixels from the text cell's top to the baseline. */
int text_ascent(Runner *r) {
    TtfFont *font = current_ttf_font(r);
    float scale = ttf_scale(r, font);
    if (!scale) {
        return text_height(r);
    }
    int ascent = 0, descent = 0, line_gap = 0;
    stbtt_GetFontVMetrics(&font->info, &ascent, &descent, &line_gap);
    return (int)((float)ascent * scale);
}

/* The text as an 8-bit coverage mask, glyphs placed as ttf_draw_text places
 * them with the cell's top-left at (pad, pad). */
static uint8_t *ttf_text_mask(Runner *r, const char *s, int pad, int *out_w, int *out_h) {
    TtfFont *font = current_ttf_font(r);
    float scale = ttf_scale(r, font);
    int mw = text_width(r, s) + pad * 2, mh = text_height(r) + pad * 2;
    if (!scale || mw <= pad * 2 || mh <= pad * 2) {
        return NULL;
    }
    uint8_t *mask = (uint8_t *)calloc((size_t)mw * (size_t)mh, 1);
    if (!mask) {
        return NULL;
    }
    int ascent = 0, descent = 0, line_gap = 0;
    stbtt_GetFontVMetrics(&font->info, &ascent, &descent, &line_gap);
    int baseline = pad + (int)((float)ascent * scale);
    const ShapedText *t = text_shape(font, scale, s);
    for (int i = 0; t && i < t->count; i++) {
        const ShapedGlyph *g = &t->glyphs[i];
        int gx = 0, sub = 0;
        glyph_place(t, g, pad, &gx, &sub);
        int w = 0, h = 0, xoff = 0, yoff = 0;
        const unsigned char *bitmap = glyph_bitmap(g->face, g->scale, g->gid, sub, &w, &h, &xoff, &yoff);
        if (bitmap) {
            gx += xoff;
            int gy = baseline + (int)lroundf(g->y) + yoff;
            for (int yy = 0; yy < h; yy++) {
                int my = gy + yy;
                if (my < 0 || my >= mh) continue;
                for (int xx = 0; xx < w; xx++) {
                    int mx = gx + xx;
                    if (mx < 0 || mx >= mw) continue;
                    uint8_t v = bitmap[yy * w + xx];
                    if (v > mask[my * mw + mx]) mask[my * mw + mx] = v;
                }
            }
        }
    }
    *out_w = mw;
    *out_h = mh;
    return mask;
}

void draw_text_rotated(Runner *r, double ax, double ay, double ox, double oy,
                       double angle, const char *s, uint32_t color) {
    double c = cos(angle), sn = sin(angle);
    if (fabs(sn) < 1e-9 && c > 0) {
        draw_text(r, ifloor(ax + ox + 0.5), ifloor(ay + oy + 0.5), s, color);
        return;
    }
    const int pad = 2;
    int mw = 0, mh = 0;
    uint8_t *mask = ttf_text_mask(r, s, pad, &mw, &mh);
    if (!mask) {
        /* No TrueType face: the bitmap font only draws upright. */
        draw_text(r, ifloor(ax + ox + 0.5), ifloor(ay + oy + 0.5), s, color);
        return;
    }
    /* Mask pixel (u, v) sits at text-frame (ox - pad + u, oy - pad + v). */
    double u0 = ox - pad, v0 = oy - pad;
    double minx = 1e300, miny = 1e300, maxx = -1e300, maxy = -1e300;
    for (int k = 0; k < 4; k++) {
        double tx = u0 + ((k & 1) ? mw : 0), ty = v0 + ((k & 2) ? mh : 0);
        double px = ax + tx * c - ty * sn, py = ay + tx * sn + ty * c;
        if (px < minx) minx = px;
        if (px > maxx) maxx = px;
        if (py < miny) miny = py;
        if (py > maxy) maxy = py;
    }
    int x0 = ifloor(minx), x1 = iceil(maxx), y0 = ifloor(miny), y1 = iceil(maxy);
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > r->width) x1 = r->width;
    if (y1 > r->height) y1 = r->height;
    for (int y = y0; y < y1; y++) {
        for (int x = x0; x < x1; x++) {
            /* Inverse-rotate the pixel centre into the mask, then bilinear. */
            double dx = x + 0.5 - ax, dy = y + 0.5 - ay;
            double u = dx * c + dy * sn - u0 - 0.5, v = -dx * sn + dy * c - v0 - 0.5;
            int iu = ifloor(u), iv = ifloor(v);
            if (iu < -1 || iv < -1 || iu >= mw || iv >= mh) continue;
            double fu = u - iu, fv = v - iv, acc = 0.0;
            for (int k = 0; k < 4; k++) {
                int su = iu + (k & 1), sv = iv + (k >> 1);
                if (su < 0 || sv < 0 || su >= mw || sv >= mh) continue;
                double wgt = ((k & 1) ? fu : 1.0 - fu) * ((k >> 1) ? fv : 1.0 - fv);
                acc += wgt * mask[sv * mw + su];
            }
            int a = (int)(acc + 0.5);
            if (a > 0) blend_pixel(r, x, y, color, a > 255 ? 255 : a);
        }
    }
    free(mask);
}

/* Dither modes match the Android renderer: 0 none, 1 atkinson, 2 bayer. */
#define DITHER_NONE 0
#define DITHER_ATKINSON 1
#define DITHER_BAYER 2

static int normalize_bayer_levels(int levels) {
    if (levels < 2) return 2;
    if (levels > 256) return 256;
    int p = 1;
    while ((p << 1) <= levels) p <<= 1;
    return p < 2 ? 2 : p;
}

/* Scale an 8-bit luma buffer into the framebuffer at absolute coords, with the
 * same dithering the Android renderer uses (fb_blit_luma). */
/* Average src (bpp 1 = luma, 4 = straight-alpha RGBA) down to dw x dh, one
 * box of source pixels per output pixel (color weighted by alpha). The blits
 * below sample nearest, which aliases (moire) once the image shrinks past
 * half size; they run on this first then. NULL on OOM. */
static uint8_t *box_downscale(const uint8_t *src, int sw, int sh, int bpp, int dw, int dh) {
    uint8_t *out = (uint8_t *)malloc((size_t)dw * (size_t)dh * (size_t)bpp);
    if (!out) return NULL;
    for (int y = 0; y < dh; y++) {
        int y0 = (int)((long long)y * sh / dh), y1 = (int)((long long)(y + 1) * sh / dh);
        if (y1 <= y0) y1 = y0 + 1;
        for (int x = 0; x < dw; x++) {
            int x0 = (int)((long long)x * sw / dw), x1 = (int)((long long)(x + 1) * sw / dw);
            if (x1 <= x0) x1 = x0 + 1;
            unsigned long long acc[4] = { 0, 0, 0, 0 }, n = 0;
            for (int yy = y0; yy < y1; yy++) {
                const uint8_t *p = src + ((size_t)yy * sw + x0) * bpp;
                for (int xx = x0; xx < x1; xx++, p += bpp, n++) {
                    if (bpp == 1) { acc[0] += p[0]; continue; }
                    acc[0] += (unsigned)p[0] * p[3]; acc[1] += (unsigned)p[1] * p[3];
                    acc[2] += (unsigned)p[2] * p[3]; acc[3] += p[3];
                }
            }
            uint8_t *o = out + ((size_t)y * dw + x) * bpp;
            if (bpp == 1) { o[0] = (uint8_t)((acc[0] + n / 2) / n); continue; }
            for (int k = 0; k < 3; k++) o[k] = acc[3] ? (uint8_t)((acc[k] + acc[3] / 2) / acc[3]) : 0;
            o[3] = (uint8_t)((acc[3] + n / 2) / n);
        }
    }
    return out;
}

static void blit_luma_scaled(Runner *r, const uint8_t *src, int sw, int sh,
                             int dx, int dy, int dw, int dh,
                             int dither, int dither_levels) {
    if (!r || !src || sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) {
        return;
    }
    if (sw >= 2 * dw || sh >= 2 * dh) {
        uint8_t *small = box_downscale(src, sw, sh, 1, dw, dh);
        if (small) {
            blit_luma_scaled(r, small, dw, dh, dx, dy, dw, dh, dither, dither_levels);
            free(small);
            return;
        }
    }

    if (dither == DITHER_BAYER) {
        static const uint8_t BAYER8[64] = {
             0, 32,  8, 40,  2, 34, 10, 42,
            48, 16, 56, 24, 50, 18, 58, 26,
            12, 44,  4, 36, 14, 46,  6, 38,
            60, 28, 52, 20, 62, 30, 54, 22,
             3, 35, 11, 43,  1, 33,  9, 41,
            51, 19, 59, 27, 49, 17, 57, 25,
            15, 47,  7, 39, 13, 45,  5, 37,
            63, 31, 55, 23, 61, 29, 53, 21
        };
        int levels = normalize_bayer_levels(dither_levels);
        int max_q = levels - 1;
        for (int y = 0; y < dh; y++) {
            int sy = (int)((long long)y * sh / dh);
            if (sy >= sh) sy = sh - 1;
            const uint8_t *srow = src + (size_t)sy * (size_t)sw;
            for (int x = 0; x < dw; x++) {
                int sx = (int)((long long)x * sw / dw);
                if (sx >= sw) sx = sw - 1;
                int scaled = (int)srow[sx] * max_q;
                int q = scaled / 255;
                int rem = scaled - q * 255;
                int t = BAYER8[((dy + y) & 7) * 8 + ((dx + x) & 7)] * 4 + 2;
                if (q < max_q && rem > t) q++;
                put_pixel(r, dx + x, dy + y, raster_pack_gray((q * 255 + max_q / 2) / max_q));
            }
        }
        return;
    }

    if (dither != DITHER_ATKINSON) {
        for (int y = 0; y < dh; y++) {
            int sy = (int)((long long)y * sh / dh);
            if (sy >= sh) sy = sh - 1;
            const uint8_t *srow = src + (size_t)sy * (size_t)sw;
            for (int x = 0; x < dw; x++) {
                int sx = (int)((long long)x * sw / dw);
                if (sx >= sw) sx = sw - 1;
                put_pixel(r, dx + x, dy + y, raster_pack_gray(srow[sx]));
            }
        }
        return;
    }

    /* Atkinson: 1/8 of the error to each of 6 forward pixels, 1/4 dropped. */
    size_t n = (size_t)dw * (size_t)dh;
    int *buf = (int *)malloc(n * sizeof(int));
    if (!buf) {
        blit_luma_scaled(r, src, sw, sh, dx, dy, dw, dh, DITHER_NONE, dither_levels);
        return;
    }
    for (int y = 0; y < dh; y++) {
        int sy = (int)((long long)y * sh / dh);
        if (sy >= sh) sy = sh - 1;
        const uint8_t *srow = src + (size_t)sy * (size_t)sw;
        for (int x = 0; x < dw; x++) {
            int sx = (int)((long long)x * sw / dw);
            if (sx >= sw) sx = sw - 1;
            buf[(size_t)y * dw + x] = srow[sx];
        }
    }
    for (int y = 0; y < dh; y++) {
        for (int x = 0; x < dw; x++) {
            size_t i = (size_t)y * dw + x;
            int old = buf[i];
            if (old < 0) old = 0; else if (old > 255) old = 255;
            int nv = old < 128 ? 0 : 255;
            int err = (old - nv) >> 3;
            buf[i] = nv;
            for (int k = 0; k < 6; k++) {
                static const int OX[6] = { 1, 2, -1, 0, 1, 0 };
                static const int OY[6] = { 0, 0,  1, 1, 1, 2 };
                int X = x + OX[k], Y = y + OY[k];
                if (X >= 0 && X < dw && Y >= 0 && Y < dh) {
                    buf[(size_t)Y * dw + X] += err;
                }
            }
        }
    }
    for (int y = 0; y < dh; y++) {
        for (int x = 0; x < dw; x++) {
            put_pixel(r, dx + x, dy + y, raster_pack_gray(buf[(size_t)y * dw + x]));
        }
    }
    free(buf);
}

/* Nearest-neighbour scale of straight-alpha RGBA bytes into the raster,
 * blended over what is there (and by ctx.setAlpha). Color hosts only. */
static void blit_rgba_scaled(Runner *r, const uint8_t *src, int sw, int sh,
                             int dx, int dy, int dw, int dh) {
    if (!r || !src || sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) {
        return;
    }
    if (sw >= 2 * dw || sh >= 2 * dh) {
        uint8_t *small = box_downscale(src, sw, sh, 4, dw, dh);
        if (small) {
            blit_rgba_scaled(r, small, dw, dh, dx, dy, dw, dh);
            free(small);
            return;
        }
    }
    for (int y = 0; y < dh; y++) {
        int sy = (int)((long long)y * sh / dh);
        if (sy >= sh) sy = sh - 1;
        const uint8_t *srow = src + (size_t)sy * (size_t)sw * 4;
        for (int x = 0; x < dw; x++) {
            int sx = (int)((long long)x * sw / dw);
            if (sx >= sw) sx = sw - 1;
            const uint8_t *p = srow + (size_t)sx * 4;
            blend_pixel(r, dx + x, dy + y, raster_pack_rgb(p[0], p[1], p[2]), p[3]);
        }
    }
}

/* opts.dither: 'none' | 'atkinson' | 'bayer'/'ordered'; levels via
 * opts.levels / opts.ditherLevels / opts.grayLevels (same keys as Android). */
static void parse_dither_options(JSContext *ctx, JSValueConst opts, int *dither, int *levels) {
    if (!JS_IsObject(opts)) {
        return;
    }
    JSValue dv = JS_GetPropertyStr(ctx, opts, "dither");
    if (JS_IsString(dv)) {
        const char *s = JS_ToCString(ctx, dv);
        if (s) {
            if (strcmp(s, "atkinson") == 0) *dither = DITHER_ATKINSON;
            else if (strcmp(s, "bayer") == 0 || strcmp(s, "ordered") == 0) *dither = DITHER_BAYER;
            else if (strcmp(s, "none") == 0) *dither = DITHER_NONE;
            JS_FreeCString(ctx, s);
        }
    }
    JS_FreeValue(ctx, dv);
    static const char *level_keys[3] = { "levels", "ditherLevels", "grayLevels" };
    for (int i = 0; i < 3; i++) {
        JSValue lv = JS_GetPropertyStr(ctx, opts, level_keys[i]);
        if (JS_IsNumber(lv)) {
            int32_t v = 0;
            if (JS_ToInt32(ctx, &v, lv) == 0 && v > 0) {
                *levels = (int)v;
            }
        }
        JS_FreeValue(ctx, lv);
    }
}

JSValue js_ctx_blit_luma(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 7) {
        return JS_UNDEFINED;
    }

    size_t offset = 0;
    size_t len = 0;
    size_t bpe = 0;
    size_t buffer_size = 0;
    JSValue array_buffer = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, &len, &bpe);
    if (JS_IsException(array_buffer)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        return JS_UNDEFINED;
    }
    uint8_t *base = JS_GetArrayBuffer(ctx, &buffer_size, array_buffer);
    if (!base || offset > buffer_size || len > buffer_size - offset) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        JS_FreeValue(ctx, array_buffer);
        return JS_UNDEFINED;
    }

    int sw = js_int_arg(ctx, argv, 1, 0);
    int sh = js_int_arg(ctx, argv, 2, 0);
    int dx = js_int_arg(ctx, argv, 3, 0);
    int dy = js_int_arg(ctx, argv, 4, 0);
    int dw = js_int_arg(ctx, argv, 5, 0);
    int dh = js_int_arg(ctx, argv, 6, 0);
    if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0 || (size_t)sw * (size_t)sh > len) {
        JS_FreeValue(ctx, array_buffer);
        return JS_UNDEFINED;
    }

    int dither = DITHER_NONE;
    int dither_levels = 2;
    if (argc >= 8) {
        parse_dither_options(ctx, argv[7], &dither, &dither_levels);
    }

    Runner *r = runner(ctx);
    long long profile_started = render_profile_start(r);
    ctx_tf_rect(r, dx, dy, dw, dh, &dx, &dy, &dw, &dh);
    if (dw > 0 && dh > 0) {
        blit_luma_scaled(r, base + offset, sw, sh, dx, dy, dw, dh,
                         dither, dither_levels);
    }
    JS_FreeValue(ctx, array_buffer);
    render_profile_finish(r, RENDER_OP_BLIT_LUMA, profile_started);
    return JS_UNDEFINED;
}

/* ---- images (stb_image, same JS surface as Android) ---- */

#define IMAGE_MAX_PIXELS (24 * 1024 * 1024)

static uint8_t *image_load_rgba(const char *path, int *out_w, int *out_h) {
    if (!path || !*path) return NULL;
    int w = 0, h = 0, channels = 0;
    uint8_t *rgba = stbi_load(path, &w, &h, &channels, 4);
    if (!rgba) return NULL;
    if ((long long)w * h > IMAGE_MAX_PIXELS) {
        stbi_image_free(rgba);
        return NULL;
    }
    if (out_w) *out_w = w;
    if (out_h) *out_h = h;
    return rgba;
}

static uint8_t *image_load_luma(const char *path, int *out_w, int *out_h) {
    int w = 0, h = 0;
    uint8_t *rgba = image_load_rgba(path, &w, &h);
    if (!rgba) return NULL;
    uint8_t *luma = (uint8_t *)malloc((size_t)w * (size_t)h);
    if (!luma) {
        stbi_image_free(rgba);
        return NULL;
    }
    for (size_t i = 0, n = (size_t)w * (size_t)h; i < n; i++) {
        const uint8_t *p = rgba + i * 4;
        /* Rec.601 luma, then flatten alpha onto white like the Android path. */
        int v = (p[0] * 77 + p[1] * 150 + p[2] * 29) >> 8;
        int a = p[3];
        luma[i] = (uint8_t)((v * a + 255 * (255 - a)) / 255);
    }
    stbi_image_free(rgba);
    if (out_w) *out_w = w;
    if (out_h) *out_h = h;
    return luma;
}

/* Image paths need the same remapping env.fs does. Widgets address files with
 * Android-style paths (VIBE_DATA is the literal /sdcard/berry-os/vibe/data), so
 * without this every VIBE_DATA-derived image silently drew nothing on Kindle. */
static char *js_image_path(JSContext *ctx, JSValueConst v) {
    const char *arg = JS_ToCString(ctx, v);
    if (!arg) return NULL;
    char *path = resolve_env_fs_path(runner(ctx), arg, 1);
    JS_FreeCString(ctx, arg);
    return path;
}

JSValue js_env_image_info(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NULL;
    char *path = js_image_path(ctx, argv[0]);
    if (!path) return JS_NULL;
    int w = 0, h = 0, channels = 0;
    int ok = stbi_info(path, &w, &h, &channels);
    free(path);
    if (!ok) return JS_NULL;
    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "width", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, obj, "height", JS_NewInt32(ctx, h));
    return obj;
}

static JSValue make_image_pixels(JSContext *ctx, const char *path, const char *format) {
    int w = 0, h = 0;
    uint8_t *data = NULL;
    size_t len = 0;
    int bpp = 1;
    if (strcmp(format, "rgba") == 0) bpp = 4;
    else if (strcmp(format, "rgb") == 0) bpp = 3;

    if (bpp == 1) {
        data = image_load_luma(path, &w, &h);
        if (!data) return JS_NULL;
        len = (size_t)w * (size_t)h;
    } else {
        uint8_t *rgba = image_load_rgba(path, &w, &h);
        if (!rgba) return JS_NULL;
        len = (size_t)w * (size_t)h * (size_t)bpp;
        data = (uint8_t *)malloc(len);
        if (!data) {
            stbi_image_free(rgba);
            return JS_NULL;
        }
        if (bpp == 4) {
            memcpy(data, rgba, len);
        } else {
            for (size_t i = 0, n = (size_t)w * (size_t)h; i < n; i++) {
                data[i * 3 + 0] = rgba[i * 4 + 0];
                data[i * 3 + 1] = rgba[i * 4 + 1];
                data[i * 3 + 2] = rgba[i * 4 + 2];
            }
        }
        stbi_image_free(rgba);
    }

    JSValue buf = JS_NewArrayBufferCopy(ctx, data, len);
    free(data);
    if (JS_IsException(buf)) {
        return JS_NULL;
    }
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue ctor = JS_GetPropertyStr(ctx, global, "Uint8Array");
    JS_FreeValue(ctx, global);
    JSValue arr = JS_CallConstructor(ctx, ctor, 1, (JSValueConst *)&buf);
    JS_FreeValue(ctx, ctor);
    JS_FreeValue(ctx, buf);
    if (JS_IsException(arr)) {
        JS_FreeValue(ctx, arr);
        return JS_NULL;
    }

    JSValue obj = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, obj, "width", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, obj, "height", JS_NewInt32(ctx, h));
    JS_SetPropertyStr(ctx, obj, "format", JS_NewString(ctx, format));
    JS_SetPropertyStr(ctx, obj, "data", arr);
    return obj;
}

JSValue js_env_image_pixels(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NULL;
    char *path = js_image_path(ctx, argv[0]);
    if (!path) return JS_NULL;
    char format[8] = "luma";
    if (argc >= 2 && JS_IsObject(argv[1])) {
        char *fmt = js_object_string_prop(ctx, argv[1], "format");
        if (fmt) {
            if (strcmp(fmt, "rgb") == 0 || strcmp(fmt, "rgba") == 0 || strcmp(fmt, "luma") == 0) {
                snprintf(format, sizeof(format), "%s", fmt);
            }
            free(fmt);
        }
    }
    JSValue out = make_image_pixels(ctx, path, format);
    free(path);
    return out;
}

JSValue js_env_image_luma(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NULL;
    char *path = js_image_path(ctx, argv[0]);
    if (!path) return JS_NULL;
    JSValue out = make_image_pixels(ctx, path, "luma");
    free(path);
    return out;
}

/* env.image(path, x, y, w, h, opts) — draw scaled to fit, aspect preserved. */
JSValue js_env_image(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 5) return JS_NewBool(ctx, 0);
    char *path = js_image_path(ctx, argv[0]);
    if (!path) return JS_NewBool(ctx, 0);
    int dx = js_int_arg(ctx, argv, 1, 0);
    int dy = js_int_arg(ctx, argv, 2, 0);
    int dw = js_int_arg(ctx, argv, 3, 0);
    int dh = js_int_arg(ctx, argv, 4, 0);
    int dither = DITHER_NONE;
    int dither_levels = 2;
    if (argc >= 6) {
        parse_dither_options(ctx, argv[5], &dither, &dither_levels);
    }

    int sw = 0, sh = 0;
    /* A color host draws an undithered image in color; a gray one (and any
     * dithered draw, which is a gray-levels technique) draws its luma. */
    int color = raster_keeps_color() && dither == DITHER_NONE;
    uint8_t *luma = color ? image_load_rgba(path, &sw, &sh) : image_load_luma(path, &sw, &sh);
    free(path);
    if (!luma) return JS_NewBool(ctx, 0);
    if (dw <= 0 || dh <= 0) {
        if (color) stbi_image_free(luma); else free(luma);
        return JS_NewBool(ctx, 0);
    }

    /* Fit inside the box, preserving aspect, centered — matches image_draw. */
    int draw_w = dw;
    int draw_h = (int)((long long)sh * dw / sw);
    if (draw_h > dh) {
        draw_h = dh;
        draw_w = (int)((long long)sw * dh / sh);
    }
    if (draw_w <= 0) draw_w = 1;
    if (draw_h <= 0) draw_h = 1;
    int off_x = dx + (dw - draw_w) / 2;
    int off_y = dy + (dh - draw_h) / 2;

    Runner *r = runner(ctx);
    ctx_tf_rect(r, off_x, off_y, draw_w, draw_h, &off_x, &off_y, &draw_w, &draw_h);
    if (draw_w <= 0 || draw_h <= 0) {
        if (color) stbi_image_free(luma); else free(luma);
        return JS_NewBool(ctx, 0);
    }
    if (color) {
        blit_rgba_scaled(r, luma, sw, sh, off_x, off_y, draw_w, draw_h);
        stbi_image_free(luma);
        return JS_NewBool(ctx, 1);
    }
    blit_luma_scaled(r, luma, sw, sh, off_x, off_y,
                     draw_w, draw_h, dither, dither_levels);
    free(luma);
    return JS_NewBool(ctx, 1);
}
