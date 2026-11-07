/* Berrry's HarfBuzz configuration, included by hb-config.hh when the build
 * passes -DHAVE_CONFIG_OVERRIDE_H (every host does: tools/kindle/
 * build-berrry-js-runner.sh, app/jni/Android.mk, app/ios/project.yml).
 *
 * HB_LEAN minus nothing we shape with: GSUB/GPOS (kern, liga, Arabic joining,
 * Indic/USE reordering), the legacy 'kern' table and the shaper fallbacks
 * (an Arabic font with no GSUB still joins) stay in. Out: AAT (morx), CFF
 * outlines and extents, color, bitmaps, drawing, variations, math, names,
 * vertical, serialization. Shaping only: glyphs are rasterized by stb_truetype
 * (engine/raster.c), so HarfBuzz never needs an outline. */
#ifndef BERRRY_HB_CONFIG_OVERRIDE_H
#define BERRRY_HB_CONFIG_OVERRIDE_H

#define HB_DISABLE_DEPRECATED
#define HB_NO_ATEXIT
#define HB_NO_BUFFER_MESSAGE
#define HB_NO_BUFFER_SERIALIZE
#define HB_NO_BUFFER_VERIFY
#define HB_NO_BITMAP
#define HB_NO_CFF
#define HB_NO_COLOR
#define HB_NO_DRAW
#define HB_NO_ERRNO
#define HB_NO_FACE_COLLECT_UNICODES
#define HB_NO_GETENV
#define HB_NO_HINTING
#define HB_NO_LAYOUT_FEATURE_PARAMS
#define HB_NO_LAYOUT_COLLECT_GLYPHS
#define HB_NO_LAYOUT_RARELY_USED
#define HB_NO_LAYOUT_UNUSED
#define HB_NO_MATH
#define HB_NO_META
#define HB_NO_METRICS
#define HB_NO_MMAP
#define HB_NO_NAME
#define HB_NO_OPEN
#define HB_NO_OT_FONT_GLYPH_NAMES
#define HB_NO_OT_SHAPE_FRACTIONS
#define HB_NO_PAINT
#define HB_NO_SETLOCALE
#define HB_NO_STYLE
#define HB_NO_SUBSET_LAYOUT
#define HB_NO_VERTICAL
#define HB_NO_VAR
#define HB_NO_AAT
#define HB_NO_VAR_COMPOSITES
#define HB_NO_VAR_HVF

/* Every host has pthreads: without this HarfBuzz falls back to std::mutex
 * off Apple, which drags in libc++ (Android links none: APP_STL := none). */
#ifndef HAVE_PTHREAD
#define HAVE_PTHREAD 1
#endif
#ifndef NDEBUG
#define NDEBUG
#endif

#endif
