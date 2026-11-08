/* engine/bidi.h -- The Unicode Bidirectional Algorithm (UAX #9).
 * Part of the Berrry widget engine; see engine/bidi.c. */
#ifndef BERRRY_BIDI_H
#define BERRRY_BIDI_H

#include <stddef.h>
#include <stdint.h>

/* Bidi_Class values, in the order of tools/gen-bidi-tables.mjs. */
enum {
    BIDI_L, BIDI_R, BIDI_AL, BIDI_EN, BIDI_ES, BIDI_ET, BIDI_AN, BIDI_CS,
    BIDI_NSM, BIDI_BN, BIDI_B, BIDI_S, BIDI_WS, BIDI_ON, BIDI_LRE, BIDI_LRO,
    BIDI_RLE, BIDI_RLO, BIDI_PDF, BIDI_LRI, BIDI_RLI, BIDI_FSI, BIDI_PDI,
    BIDI_CLASS_COUNT
};

/* Paragraph direction for bidi_levels. */
#define BIDI_DIR_LTR 0
#define BIDI_DIR_RTL 1
#define BIDI_DIR_AUTO (-1) /* P2/P3: first strong character, else LTR */

/* Deepest explicit embedding level (BD2). Levels fit in a uint8_t. */
#define BIDI_MAX_DEPTH 125

const char *bidi_unicode_version(void);
int bidi_class(uint32_t cp);

/* Bytes of scratch bidi_levels needs for n characters. */
size_t bidi_work_size(int n);

/* Resolves the embedding level of each of n characters, writing levels[n].
 * The text is one line: a paragraph separator (class B) ends a paragraph and
 * the next one starts after it, each with its own direction when dir is
 * BIDI_DIR_AUTO. Rules P2-P3, X1-X10, W1-W7, N0-N2, I1-I2 and L1 are applied,
 * so the levels are ready for L2 (bidi_reorder).
 *
 * cps gives the characters; it may be NULL when cls is given (no bracket
 * pairs, as in BidiTest.txt). cls gives the Bidi_Class of each character; NULL
 * looks it up from cps. Characters X9 removes (embeddings, overrides, PDF,
 * BN) get the level of the character before them (the paragraph level at the
 * start), or the paragraph level when L1 resets them, so they never split a
 * run; UAX #9 leaves their level open.
 *
 * work must hold bidi_work_size(n) bytes, aligned for int32_t; nothing is
 * allocated. Returns the level of the first paragraph, or -1 when n <= 0 or
 * an argument is missing. */
int bidi_levels(const uint32_t *cps, const uint8_t *cls, int n, int dir,
                uint8_t *levels, void *work);

/* L2: fills order[n] with the logical index shown at each visual position,
 * left to right. Returns the highest level. */
int bidi_reorder(const uint8_t *levels, int n, int *order);

#endif
