/* engine/tests/bidi_test.c -- engine/bidi.c against Unicode's conformance
 * files. Run by scripts/test-bidi.sh:
 *
 *   bidi_test BidiTest.txt BidiCharacterTest.txt
 *
 * BidiTest.txt gives Bidi_Class sequences, a set of paragraph directions,
 * the expected levels ('x' for what X9 removes) and the visual order of the
 * rest. BidiCharacterTest.txt gives code points (so bracket pairs are
 * exercised), one direction, the paragraph level, levels and order. Prints
 * the pass/fail counts and the first few failures; exits 1 on any failure. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bidi.h"

#define MAXN 512

static const char *const NAMES[BIDI_CLASS_COUNT] = {
    "L", "R", "AL", "EN", "ES", "ET", "AN", "CS", "NSM", "BN", "B", "S",
    "WS", "ON", "LRE", "LRO", "RLE", "RLO", "PDF", "LRI", "RLI", "FSI", "PDI"};

static int removed(int c) {
    return c == BIDI_BN || c == BIDI_LRE || c == BIDI_LRO || c == BIDI_RLE ||
           c == BIDI_RLO || c == BIDI_PDF;
}

static int32_t g_work[MAXN * 4];
static int g_shown;

/* Levels ("x" = any) and order checked against the result for n chars. */
static int check(const uint8_t *cls, int n, const uint8_t *lv, const int *exp_lv,
                 const int *exp_order, int nexp_order) {
    for (int i = 0; i < n; i++) {
        if (exp_lv[i] >= 0 && exp_lv[i] != lv[i]) return 0;
    }
    int order[MAXN], k = 0;
    bidi_reorder(lv, n, order);
    for (int i = 0; i < n; i++) {
        if (removed(cls[order[i]])) continue;
        if (k >= nexp_order || order[i] != exp_order[k]) return 0;
        k++;
    }
    return k == nexp_order;
}

static int parse_ints(char *s, int *out, int max) {
    int n = 0;
    for (char *tok = strtok(s, " \t"); tok && n < max; tok = strtok(NULL, " \t")) {
        out[n++] = tok[0] == 'x' ? -1 : atoi(tok);
    }
    return n;
}

static void run_bidi_test(const char *path, long *pass, long *fail) {
    FILE *f = fopen(path, "r");
    if (!f) {
        perror(path);
        exit(2);
    }
    static char line[8192];
    int exp_lv[MAXN], exp_order[MAXN], nlv = 0, norder = 0;
    long lineno = 0;
    while (fgets(line, sizeof(line), f)) {
        lineno++;
        line[strcspn(line, "\r\n")] = 0;
        if (!line[0] || line[0] == '#') continue;
        if (!strncmp(line, "@Levels:", 8)) {
            nlv = parse_ints(line + 8, exp_lv, MAXN);
            continue;
        }
        if (!strncmp(line, "@Reorder:", 9)) {
            norder = parse_ints(line + 9, exp_order, MAXN);
            continue;
        }
        if (line[0] == '@') continue;
        char *semi = strchr(line, ';');
        if (!semi) continue;
        *semi = 0;
        int bits = atoi(semi + 1);
        uint8_t cls[MAXN];
        int n = 0;
        for (char *tok = strtok(line, " "); tok; tok = strtok(NULL, " ")) {
            int c = 0;
            while (c < BIDI_CLASS_COUNT && strcmp(NAMES[c], tok)) c++;
            if (c == BIDI_CLASS_COUNT) {
                fprintf(stderr, "%s:%ld: bad class %s\n", path, lineno, tok);
                exit(2);
            }
            cls[n++] = (uint8_t)c;
        }
        if (n != nlv) {
            fprintf(stderr, "%s:%ld: %d classes, %d levels\n", path, lineno, n, nlv);
            exit(2);
        }
        static const int dirs[3] = {BIDI_DIR_AUTO, BIDI_DIR_LTR, BIDI_DIR_RTL};
        for (int d = 0; d < 3; d++) {
            if (!(bits & (1 << d))) continue;
            uint8_t lv[MAXN];
            bidi_levels(NULL, cls, n, dirs[d], lv, g_work);
            if (check(cls, n, lv, exp_lv, exp_order, norder)) {
                (*pass)++;
            } else {
                (*fail)++;
                if (g_shown++ < 10) {
                    printf("FAIL %s:%ld dir=%d got levels", path, lineno, dirs[d]);
                    for (int i = 0; i < n; i++) printf(" %d", lv[i]);
                    printf("\n");
                }
            }
        }
    }
    fclose(f);
}

static void run_char_test(const char *path, long *pass, long *fail) {
    FILE *f = fopen(path, "r");
    if (!f) {
        perror(path);
        exit(2);
    }
    static char line[8192];
    long lineno = 0;
    while (fgets(line, sizeof(line), f)) {
        lineno++;
        line[strcspn(line, "\r\n")] = 0;
        if (!line[0] || line[0] == '#') continue;
        char *field[5];
        char *p = line;
        for (int i = 0; i < 5; i++) {
            field[i] = p;
            p = strchr(p, ';');
            if (p) *p++ = 0;
            else if (i < 4) {
                fprintf(stderr, "%s:%ld: short line\n", path, lineno);
                exit(2);
            }
        }
        uint32_t cps[MAXN];
        uint8_t cls[MAXN];
        int n = 0;
        for (char *tok = strtok(field[0], " "); tok && n < MAXN; tok = strtok(NULL, " ")) {
            cps[n] = (uint32_t)strtoul(tok, NULL, 16);
            cls[n] = (uint8_t)bidi_class(cps[n]);
            n++;
        }
        int dir = atoi(field[1]);
        dir = dir == 2 ? BIDI_DIR_AUTO : dir;
        int exp_par = atoi(field[2]);
        int exp_lv[MAXN], exp_order[MAXN];
        int nlv = parse_ints(field[3], exp_lv, MAXN);
        int norder = parse_ints(field[4], exp_order, MAXN);
        if (nlv != n) {
            fprintf(stderr, "%s:%ld: %d chars, %d levels\n", path, lineno, n, nlv);
            exit(2);
        }
        uint8_t lv[MAXN];
        int par = bidi_levels(cps, NULL, n, dir, lv, g_work);
        if (par == exp_par && check(cls, n, lv, exp_lv, exp_order, norder)) {
            (*pass)++;
        } else {
            (*fail)++;
            if (g_shown++ < 10) {
                printf("FAIL %s:%ld par=%d got levels", path, lineno, par);
                for (int i = 0; i < n; i++) printf(" %d", lv[i]);
                printf("\n");
            }
        }
    }
    fclose(f);
}

int main(int argc, char **argv) {
    if (argc != 3) {
        fprintf(stderr, "usage: %s BidiTest.txt BidiCharacterTest.txt\n", argv[0]);
        return 2;
    }
    long p1 = 0, f1 = 0, p2 = 0, f2 = 0;
    run_bidi_test(argv[1], &p1, &f1);
    run_char_test(argv[2], &p2, &f2);
    printf("Unicode %s tables\n", bidi_unicode_version());
    printf("BidiTest.txt:          %ld passed, %ld failed\n", p1, f1);
    printf("BidiCharacterTest.txt: %ld passed, %ld failed\n", p2, f2);
    return f1 || f2 ? 1 : 0;
}
