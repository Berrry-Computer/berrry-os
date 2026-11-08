/* engine/bidi.c -- The Unicode Bidirectional Algorithm (UAX #9).
 * Part of the Berrry widget engine; see docs/architecture.md.
 *
 * shape.c asks for one embedding level per character of a line and puts its
 * shaped runs in visual order from them. This is the whole algorithm for a
 * line that is also its own paragraph(s): P2-P3, X1-X10 (embeddings,
 * overrides, isolates), W1-W7, N0 (bracket pairs), N1-N2, I1-I2, L1, and L2
 * as a separate reorder. Mirroring (L4) is left to HarfBuzz, which mirrors
 * the glyphs of a right-to-left run itself.
 *
 * The data is generated from the Unicode Character Database by
 * tools/gen-bidi-tables.mjs into bidi_tables.h. scripts/test-bidi.sh runs
 * Unicode's BidiTest.txt and BidiCharacterTest.txt against it.
 *
 * The caller passes the scratch (bidi_work_size); nothing is allocated. */
#include "bidi.h"

#include <string.h>

#include "bidi_tables.h"

const char *bidi_unicode_version(void) { return BIDI_UNICODE_VERSION; }

int bidi_class(uint32_t cp) {
    if (cp >= 0x110000) return BIDI_L;
    unsigned b2 = bidi_stage1[cp >> (BIDI_SHIFT_LO + BIDI_SHIFT_MID)];
    unsigned b3 = bidi_stage2[(b2 << BIDI_SHIFT_MID) |
                              ((cp >> BIDI_SHIFT_LO) & ((1u << BIDI_SHIFT_MID) - 1))];
    return bidi_stage3[(b3 << BIDI_SHIFT_LO) | (cp & ((1u << BIDI_SHIFT_LO) - 1))];
}

/* Bidi_Paired_Bracket_Type: 0 none, 1 open, 2 close; *key matches an opener
 * to its closer (canonical equivalents fold together). */
static int bracket_type(uint32_t cp, unsigned *key) {
    if (cp > 0xFFFF) return 0;
    int lo = 0, hi = (int)(sizeof(bidi_brackets) / sizeof(bidi_brackets[0])) - 1;
    while (lo <= hi) {
        int mid = (lo + hi) >> 1;
        uint32_t c = bidi_brackets[mid].cp;
        if (c == cp) {
            *key = bidi_brackets[mid].key;
            return bidi_brackets[mid].type;
        }
        if (c < cp) lo = mid + 1;
        else hi = mid - 1;
    }
    return 0;
}

#define BIT(c) (1u << (c))
/* Classes that can put anything above level 0 in a left-to-right paragraph. */
#define RAISES (BIT(BIDI_R) | BIT(BIDI_AL) | BIT(BIDI_AN) | BIT(BIDI_LRE) | BIT(BIDI_LRO) | \
                BIT(BIDI_RLE) | BIT(BIDI_RLO) | BIT(BIDI_LRI) | BIT(BIDI_RLI) | BIT(BIDI_FSI))
#define ISO_INIT (BIT(BIDI_LRI) | BIT(BIDI_RLI) | BIT(BIDI_FSI))
/* NI of N1/N2, by the type the W rules leave. */
#define NEUTRAL (BIT(BIDI_B) | BIT(BIDI_S) | BIT(BIDI_WS) | BIT(BIDI_ON) | ISO_INIT | BIT(BIDI_PDI))
/* What L1 sends back to the paragraph level before a separator or the line
 * end: whitespace, isolate controls, and what X9 removed. */
#define L1_TRAIL (BIT(BIDI_WS) | ISO_INIT | BIT(BIDI_PDI) | BIT(BIDI_BN) | BIT(BIDI_LRE) | \
                  BIT(BIDI_LRO) | BIT(BIDI_RLE) | BIT(BIDI_RLO) | BIT(BIDI_PDF))
#define IS(set, c) (((set) >> (c)) & 1u)

/* N0/N1 view of a resolved type: L, R (EN and AN count as R), else -1. */
static int strong_dir(int c) {
    if (c == BIDI_L) return BIDI_L;
    if (c == BIDI_R || c == BIDI_EN || c == BIDI_AN) return BIDI_R;
    return -1;
}

size_t bidi_work_size(int n) {
    return n > 0 ? (size_t)n * (3 * sizeof(int32_t) + 2) : 0;
}

typedef struct {
    const uint32_t *cps;
    const uint8_t *orig; /* Bidi_Class */
    uint8_t *t;          /* current type; BIDI_BN marks what X9 removed */
    uint8_t *lv;
    int32_t *match;      /* BD9: initiator <-> matching PDI, else -1 */
    int32_t *seq;        /* the isolating run sequence being resolved */
    int32_t *pair;       /* per sequence position: closing bracket position */
} Bidi;

/* P2/P3 over [from, to): 0 for L, 1 for R/AL, -1 when there is no strong
 * character (isolates are skipped to their matching PDI). */
static int first_strong(const Bidi *b, int from, int to) {
    for (int i = from; i < to; i++) {
        int c = b->orig[i];
        if (c == BIDI_L) return 0;
        if (c == BIDI_R || c == BIDI_AL) return 1;
        if (IS(ISO_INIT, c)) {
            if (b->match[i] < 0) return -1;
            i = b->match[i];
        }
    }
    return -1;
}

/* W1-W7, N0-N2 over one isolating run sequence of len positions. */
static void resolve_sequence(Bidi *b, int len, int level, int sos, int eos) {
    uint8_t *t = b->t;
    const int32_t *seq = b->seq;
    int e = (level & 1) ? BIDI_R : BIDI_L;

    /* W1 (NSM), W2 (EN after AL), W3 (AL is R) in one pass. */
    int prev = sos, strong = sos;
    for (int k = 0; k < len; k++) {
        int c = t[seq[k]];
        if (c == BIDI_NSM) c = IS(ISO_INIT | BIT(BIDI_PDI), prev) ? BIDI_ON : prev;
        if (c == BIDI_EN && strong == BIDI_AL) c = BIDI_AN;
        if (c == BIDI_L || c == BIDI_R || c == BIDI_AL) strong = c;
        prev = c;
        t[seq[k]] = (uint8_t)(c == BIDI_AL ? BIDI_R : c);
    }
    /* W4: one separator between two numbers of a kind. */
    for (int k = 1; k + 1 < len; k++) {
        int c = t[seq[k]];
        if (c != BIDI_ES && c != BIDI_CS) continue;
        int a = t[seq[k - 1]], z = t[seq[k + 1]];
        if (a == BIDI_EN && z == BIDI_EN) t[seq[k]] = BIDI_EN;
        else if (c == BIDI_CS && a == BIDI_AN && z == BIDI_AN) t[seq[k]] = BIDI_AN;
    }
    /* W5: terminators next to a European number; W6: the rest are ON. */
    for (int k = 0; k < len;) {
        int c = t[seq[k]];
        if (c != BIDI_ET) {
            if (c == BIDI_ES || c == BIDI_CS) t[seq[k]] = BIDI_ON;
            k++;
            continue;
        }
        int z = k;
        while (z < len && t[seq[z]] == BIDI_ET) z++;
        int to = ((k > 0 && t[seq[k - 1]] == BIDI_EN) || (z < len && t[seq[z]] == BIDI_EN))
                     ? BIDI_EN : BIDI_ON;
        for (; k < z; k++) t[seq[k]] = (uint8_t)to;
    }
    /* W7: a European number after L (or an L sos) is L. */
    strong = sos;
    for (int k = 0; k < len; k++) {
        int c = t[seq[k]];
        if (c == BIDI_L || c == BIDI_R) strong = c;
        else if (c == BIDI_EN && strong == BIDI_L) t[seq[k]] = BIDI_L;
    }

    /* N0: bracket pairs (BD16, a 63-deep stack of ON openers). */
    if (b->cps) {
        struct { unsigned key; int pos; } st[63];
        int sp = 0, any = 0;
        int32_t *pair = b->pair;
        for (int k = 0; k < len; k++) pair[k] = -1;
        for (int k = 0; k < len; k++) {
            if (t[seq[k]] != BIDI_ON) continue;
            unsigned key;
            int bt = bracket_type(b->cps[seq[k]], &key);
            if (bt == 1) {
                if (sp == 63) break;
                st[sp].key = key;
                st[sp].pos = k;
                sp++;
            } else if (bt == 2) {
                for (int j = sp - 1; j >= 0; j--) {
                    if (st[j].key == key) {
                        pair[st[j].pos] = k;
                        sp = j;
                        any = 1;
                        break;
                    }
                }
            }
        }
        for (int o = 0; any && o < len; o++) {
            int c = pair[o];
            if (c < 0) continue;
            int found_e = 0, found_o = 0;
            for (int m = o + 1; m < c; m++) {
                int d = strong_dir(t[seq[m]]);
                if (d == e) {
                    found_e = 1;
                    break;
                }
                if (d >= 0) found_o = 1;
            }
            int dir;
            if (found_e) {
                dir = e;
            } else if (found_o) {
                int ctx = sos;
                for (int m = o - 1; m >= 0; m--) {
                    int d = strong_dir(t[seq[m]]);
                    if (d >= 0) {
                        ctx = d;
                        break;
                    }
                }
                dir = ctx;
            } else {
                continue;
            }
            t[seq[o]] = t[seq[c]] = (uint8_t)dir;
            /* NSMs that followed a bracket take its new type. */
            for (int m = o + 1; m < len && b->orig[seq[m]] == BIDI_NSM; m++) t[seq[m]] = (uint8_t)dir;
            for (int m = c + 1; m < len && b->orig[seq[m]] == BIDI_NSM; m++) t[seq[m]] = (uint8_t)dir;
        }
    }

    /* N1/N2: a run of neutrals between two of one direction takes it, else
     * the embedding direction. */
    for (int k = 0; k < len;) {
        if (!IS(NEUTRAL, t[seq[k]])) {
            k++;
            continue;
        }
        int z = k;
        while (z < len && IS(NEUTRAL, t[seq[z]])) z++;
        int before = k == 0 ? sos : strong_dir(t[seq[k - 1]]);
        int after = z == len ? eos : strong_dir(t[seq[z]]);
        int to = before == after ? before : e;
        for (; k < z; k++) t[seq[k]] = (uint8_t)to;
    }
}

/* Everything for one paragraph, [s, e). Returns its level. */
static int paragraph(Bidi *b, int s, int e, int dir) {
    const uint8_t *orig = b->orig;
    uint8_t *t = b->t, *lv = b->lv;
    int32_t *match = b->match;

    /* BD9: matching PDIs, with the pair array as the stack. */
    int sp = 0;
    for (int i = s; i < e; i++) {
        match[i] = -1;
        if (IS(ISO_INIT, orig[i])) {
            b->pair[sp++] = i;
        } else if (orig[i] == BIDI_PDI && sp > 0) {
            int k = b->pair[--sp];
            match[k] = i;
            match[i] = k;
        }
    }

    int pl = dir >= 0 ? dir : first_strong(b, s, e);
    if (pl < 0) pl = 0;

    /* X1-X8. */
    struct { uint8_t level, ovr, iso; } st[BIDI_MAX_DEPTH + 2];
    int depth = 0, over_iso = 0, over_emb = 0, valid_iso = 0;
    st[0].level = (uint8_t)pl;
    st[0].ovr = BIDI_ON;
    st[0].iso = 0;
    for (int i = s; i < e; i++) {
        int c = orig[i];
        switch (c) {
        case BIDI_RLE: case BIDI_LRE: case BIDI_RLO: case BIDI_LRO: {
            int cur = st[depth].level;
            int nl = (c == BIDI_RLE || c == BIDI_RLO) ? (cur + 1) | 1 : (cur + 2) & ~1;
            lv[i] = (uint8_t)cur;
            t[i] = BIDI_BN;
            if (nl <= BIDI_MAX_DEPTH && !over_iso && !over_emb) {
                depth++;
                st[depth].level = (uint8_t)nl;
                st[depth].ovr = c == BIDI_RLO ? BIDI_R : c == BIDI_LRO ? BIDI_L : BIDI_ON;
                st[depth].iso = 0;
            } else if (!over_iso) {
                over_emb++;
            }
            break;
        }
        case BIDI_RLI: case BIDI_LRI: case BIDI_FSI: {
            int cur = st[depth].level;
            lv[i] = (uint8_t)cur;
            if (st[depth].ovr != BIDI_ON) t[i] = st[depth].ovr;
            int rtl = c == BIDI_RLI;
            if (c == BIDI_FSI) rtl = first_strong(b, i + 1, match[i] >= 0 ? match[i] : e) == 1;
            int nl = rtl ? (cur + 1) | 1 : (cur + 2) & ~1;
            if (nl <= BIDI_MAX_DEPTH && !over_iso && !over_emb) {
                valid_iso++;
                depth++;
                st[depth].level = (uint8_t)nl;
                st[depth].ovr = BIDI_ON;
                st[depth].iso = 1;
            } else {
                over_iso++;
            }
            break;
        }
        case BIDI_PDI:
            if (over_iso) {
                over_iso--;
            } else if (valid_iso) {
                over_emb = 0;
                while (!st[depth].iso) depth--;
                depth--;
                valid_iso--;
            }
            lv[i] = st[depth].level;
            if (st[depth].ovr != BIDI_ON) t[i] = st[depth].ovr;
            break;
        case BIDI_PDF:
            if (over_iso) {
            } else if (over_emb) {
                over_emb--;
            } else if (!st[depth].iso && depth > 0) {
                depth--;
            }
            lv[i] = st[depth].level;
            t[i] = BIDI_BN;
            break;
        case BIDI_B:
            lv[i] = (uint8_t)pl;
            break;
        case BIDI_BN:
            lv[i] = st[depth].level;
            break;
        default:
            lv[i] = st[depth].level;
            if (st[depth].ovr != BIDI_ON) t[i] = st[depth].ovr;
            break;
        }
    }

    /* X10: each level run that does not continue an isolate's sequence
     * starts one; W, N0 and N rules run per sequence. */
    int prev_level = -1;
    for (int i = s; i < e; i++) {
        if (t[i] == BIDI_BN) continue;
        int level = lv[i], before = prev_level;
        prev_level = level;
        if (level == before) continue;
        if (orig[i] == BIDI_PDI && match[i] >= 0) continue;
        int len = 0, j = i, last = i;
        for (;;) {
            int k;
            for (k = j; k < e; k++) {
                if (t[k] == BIDI_BN) continue;
                if (lv[k] != level) break;
                b->seq[len++] = k;
                last = k;
            }
            int m = match[last];
            if (IS(ISO_INIT, orig[last]) && m > last && lv[m] == level) {
                j = m;
                continue;
            }
            break;
        }
        int lo = before < 0 ? pl : before;
        int sos = ((level > lo ? level : lo) & 1) ? BIDI_R : BIDI_L;
        int hi = pl;
        if (!IS(ISO_INIT, orig[last])) {
            for (int k = last + 1; k < e; k++) {
                if (t[k] != BIDI_BN) {
                    hi = lv[k];
                    break;
                }
            }
        }
        int eos = ((level > hi ? level : hi) & 1) ? BIDI_R : BIDI_L;
        resolve_sequence(b, len, level, sos, eos);
    }

    /* I1/I2; what X9 removed takes the level before it. */
    for (int i = s; i < e; i++) {
        int c = t[i];
        if (c == BIDI_BN) {
            lv[i] = i == s ? (uint8_t)pl : lv[i - 1];
        } else if (lv[i] & 1) {
            if (c == BIDI_L || c == BIDI_EN || c == BIDI_AN) lv[i]++;
        } else {
            if (c == BIDI_R) lv[i]++;
            else if (c == BIDI_EN || c == BIDI_AN) lv[i] += 2;
        }
    }

    /* L1: separators, and whitespace before them or the line end, go back to
     * the paragraph level. */
    int trail = 1;
    for (int i = e - 1; i >= s; i--) {
        int c = orig[i];
        if (c == BIDI_B || c == BIDI_S) {
            lv[i] = (uint8_t)pl;
            trail = 1;
        } else if (trail && IS(L1_TRAIL, c)) {
            lv[i] = (uint8_t)pl;
        } else {
            trail = 0;
        }
    }
    return pl;
}

int bidi_levels(const uint32_t *cps, const uint8_t *cls, int n, int dir,
                uint8_t *levels, void *work) {
    if (n <= 0 || !levels || !work || (!cps && !cls)) return -1;
    Bidi b;
    b.cps = cps;
    b.match = (int32_t *)work;
    b.seq = b.match + n;
    b.pair = b.seq + n;
    b.t = (uint8_t *)(b.pair + n);
    b.lv = levels;
    if (cls) {
        b.orig = cls;
    } else {
        uint8_t *o = b.t + n;
        for (int i = 0; i < n; i++) o[i] = (uint8_t)bidi_class(cps[i]);
        b.orig = o;
    }
    if (dir > 0) dir = 1;
    if (dir != BIDI_DIR_RTL) {
        /* Nothing right-to-left and nothing explicit: all level 0. */
        int i = 0;
        while (i < n && !IS(RAISES, b.orig[i])) i++;
        if (i == n) {
            memset(levels, 0, (size_t)n);
            return 0;
        }
    }
    memcpy(b.t, b.orig, (size_t)n);
    int first = -1;
    for (int s = 0; s < n;) {
        int e = s;
        while (e < n && b.orig[e] != BIDI_B) e++;
        if (e < n) e++;
        int pl = paragraph(&b, s, e, dir);
        if (first < 0) first = pl;
        s = e;
    }
    return first;
}

int bidi_reorder(const uint8_t *levels, int n, int *order) {
    int maxl = 0, minodd = 255;
    for (int i = 0; i < n; i++) {
        order[i] = i;
        if (levels[i] > maxl) maxl = levels[i];
        if ((levels[i] & 1) && levels[i] < minodd) minodd = levels[i];
    }
    for (int lv = maxl; lv >= minodd; lv--) {
        for (int a = 0; a < n;) {
            if (levels[order[a]] < lv) {
                a++;
                continue;
            }
            int z = a;
            while (z + 1 < n && levels[order[z + 1]] >= lv) z++;
            for (int i = a, j = z; i < j; i++, j--) {
                int tmp = order[i];
                order[i] = order[j];
                order[j] = tmp;
            }
            a = z + 1;
        }
    }
    return maxl;
}
