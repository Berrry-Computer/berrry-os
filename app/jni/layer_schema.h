#ifndef VIBE_LAYER_SCHEMA_H
#define VIBE_LAYER_SCHEMA_H

#include <stdint.h>

/* Stable binary layout shared by the native compositor and env.layers.buffer().
 * PRESENT is structure-of-arrays: values[field * LAYER_MAX_LAYERS + slot]. */
#define LAYER_MAX_LAYERS 16384u
#define LAYER_FIELD_COUNT 24u
#define LAYER_PATCH_CAPACITY 65536u
#define LAYER_ANIM_CAPACITY 65536u

typedef enum {
    LAYER_FIELD_POS_X = 0,
    LAYER_FIELD_POS_Y,
    LAYER_FIELD_BOUNDS_W,
    LAYER_FIELD_BOUNDS_H,
    LAYER_FIELD_ANCHOR_X,
    LAYER_FIELD_ANCHOR_Y,
    LAYER_FIELD_MAT_0,
    LAYER_FIELD_MAT_1,
    LAYER_FIELD_MAT_2,
    LAYER_FIELD_MAT_3,
    LAYER_FIELD_MAT_4,
    LAYER_FIELD_MAT_5,
    LAYER_FIELD_MAT_6,
    LAYER_FIELD_MAT_7,
    LAYER_FIELD_MAT_8,
    LAYER_FIELD_MAT_9,
    LAYER_FIELD_MAT_10,
    LAYER_FIELD_MAT_11,
    LAYER_FIELD_MAT_12,
    LAYER_FIELD_MAT_13,
    LAYER_FIELD_MAT_14,
    LAYER_FIELD_MAT_15,
    LAYER_FIELD_OPACITY,
    LAYER_FIELD_TEX_ID,
} LayerField;

/* Four 32-bit words, intentionally viewable as both Uint32Array and
 * Float32Array. word0 packs slot in bits 0..15 and field in bits 16..23;
 * word1/2 are float bits for target/duration-ms; word3 is the ease preset. */
typedef struct {
    uint32_t slot_field;
    float to;
    float duration_ms;
    uint32_t ease;
} LayerPatch;

#endif
