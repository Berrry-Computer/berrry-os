/*
 * aotcalltrace.c: QEMU TCG plugin (linux-user, aarch64 guest) that records
 * every call into and inside a Bun AOT code image.
 *
 * The AOT code is mapped at a random address at load time, so the plugin
 * finds it from the syscalls: the first mmap/mprotect that makes `codesize`
 * bytes executable is taken as the code base. Function starts come from a
 * file of little-endian u32 offsets (relative to the code base, sorted), as
 * written by `node aotimage.mjs starts`.
 *
 * Output (prefix given by out=):
 *   <out>.calls   pc_off target kind count   (bl/blr/br sites in the image;
 *                 target is image-relative when inside, else absolute|1<<63;
 *                 kind: b=bl r=blr j=br; for blr the x9 value is appended)
 *   <out>.tbs     tb_off n_insns count       (executed blocks in the image)
 *   <out>.entries fid count                  (function entries)
 *   <out>.seq     u32 events: fid = entry, 0x80000000|fid = ret, capped
 *   <out>.info    base, totals (total_insns = every guest instruction, all code)
 *
 * Args: codesize=0x...,starts=FILE,out=PREFIX[,seqcap=N][,execmin=N]
 *       execmin=N: the first executable mmap of at least N bytes is the code (2.1.339: 0x8000000)
 * Build: gcc -O2 -shared -fPIC $(pkg-config --cflags glib-2.0) -o
 *        libaotcalltrace.so aotcalltrace.c
 * Run:   qemu-aarch64 -plugin ./libaotcalltrace.so,codesize=...,starts=...,out=...
 * The tables are written at exit, or when the file <out>.dump appears.
 */
#include <glib.h>
#include <inttypes.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <qemu-plugin.h>

QEMU_PLUGIN_EXPORT int qemu_plugin_version = QEMU_PLUGIN_VERSION;

static uint64_t codesize, base, execmin;
static uint32_t *starts; static size_t nstarts;
static char outp[512];
static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static uint32_t *seq; static size_t nseq, seqcap = 64u << 20;
static uint64_t *entries;

/* open-addressing map: (a, b, c) -> count */
typedef struct { uint64_t a, b, c, n; } Ent;
typedef struct { Ent *t; size_t cap, len; } Map;
static Map calls, tbs;
static void map_add(Map *m, uint64_t a, uint64_t b, uint64_t c, uint64_t k)
{
    if (m->len * 2 >= m->cap) {
        Map n = { calloc(m->cap ? m->cap * 2 : 1 << 16, sizeof(Ent)), m->cap ? m->cap * 2 : 1 << 16, 0 };
        for (size_t i = 0; i < m->cap; i++) if (m->t[i].n) map_add(&n, m->t[i].a, m->t[i].b, m->t[i].c, m->t[i].n);
        free(m->t); *m = n;
    }
    uint64_t h = (a * 0x9E3779B97F4A7C15ull) ^ (b * 0xC2B2AE3D27D4EB4Full) ^ (c * 0x165667B19E3779F9ull);
    for (size_t i = h & (m->cap - 1);; i = (i + 1) & (m->cap - 1)) {
        Ent *e = &m->t[i];
        if (!e->n) { e->a = a; e->b = b; e->c = c; e->n = k; m->len++; return; }
        if (e->a == a && e->b == b && e->c == c) { e->n += k; return; }
    }
}

static long fid_of(uint64_t off) /* exact function start -> index, else -1 */
{
    size_t lo = 0, hi = nstarts;
    while (lo < hi) { size_t m = (lo + hi) / 2; if (starts[m] < off) lo = m + 1; else hi = m; }
    return lo < nstarts && starts[lo] == off ? (long)lo : -1;
}
static long fid_containing(uint64_t off)
{
    size_t lo = 0, hi = nstarts;
    while (lo < hi) { size_t m = (lo + hi) / 2; if (starts[m] <= off) lo = m + 1; else hi = m; }
    return (long)lo - 1;
}

/* per-vCPU pending call: site offset + kind, and x9 for blr */
typedef struct { uint64_t site; int kind; uint64_t x9; } Pending;
static Pending pend[256];
static struct qemu_plugin_register *reg_x9[256];

static void push(uint32_t ev) { if (seq && nseq < seqcap) seq[nseq++] = ev; }

static void tb_exec(unsigned int vcpu, void *ud)
{
    uint64_t v = (uint64_t)(uintptr_t)ud;
    Pending *p = &pend[vcpu & 255];
    int in = base && v - base < codesize;
    if (!p->kind && !in) return;
    pthread_mutex_lock(&mu);
    if (p->kind) {
        uint64_t tgt = in ? v - base : (v | 1ull << 63);
        map_add(&calls, p->site, tgt, (uint64_t)p->kind << 56 | (p->x9 & 0xffffffffffffull), 1);
        p->kind = 0;
    }
    if (in) {
        long f = fid_of(v - base);
        if (f >= 0) { entries[f]++; push((uint32_t)f); }
    }
    pthread_mutex_unlock(&mu);
}
static uint64_t total_insns;
static void tb_all(unsigned int vcpu, void *ud) { __atomic_fetch_add(&total_insns, (uint64_t)(uintptr_t)ud, __ATOMIC_RELAXED); }
static void tb_count(unsigned int vcpu, void *ud)
{
    uint64_t v = (uint64_t)(uintptr_t)ud; /* off<<16 | n */
    pthread_mutex_lock(&mu);
    map_add(&tbs, v >> 16, v & 0xffff, 0, 1);
    pthread_mutex_unlock(&mu);
}
static void on_call(unsigned int vcpu, void *ud)
{
    uint64_t u = (uint64_t)(uintptr_t)ud; /* off<<2 | kind */
    Pending *p = &pend[vcpu & 255];
    p->site = u >> 2; p->kind = "?brj"[u & 3]; p->x9 = 0;
    if ((u & 3) == 2 && reg_x9[vcpu & 255]) {
        GByteArray *b = g_byte_array_new();
        if (qemu_plugin_read_register(reg_x9[vcpu & 255], b) == 8) memcpy(&p->x9, b->data, 8);
        g_byte_array_free(b, TRUE);
    }
}
static void on_ret(unsigned int vcpu, void *ud)
{
    uint64_t off = (uint64_t)(uintptr_t)ud;
    long f = fid_containing(off);
    pthread_mutex_lock(&mu); push(0x80000000u | (uint32_t)f); pthread_mutex_unlock(&mu);
}

static void tb_trans(qemu_plugin_id_t id, struct qemu_plugin_tb *tb)
{
    uint64_t v = qemu_plugin_tb_vaddr(tb);
    size_t n = qemu_plugin_tb_n_insns(tb);
    qemu_plugin_register_vcpu_tb_exec_cb(tb, tb_exec, QEMU_PLUGIN_CB_NO_REGS, (void *)(uintptr_t)v);
    qemu_plugin_register_vcpu_tb_exec_cb(tb, tb_all, QEMU_PLUGIN_CB_NO_REGS, (void *)(uintptr_t)n);
    if (!base || v - base >= codesize) return;
    qemu_plugin_register_vcpu_tb_exec_cb(tb, tb_count, QEMU_PLUGIN_CB_NO_REGS,
                                         (void *)(uintptr_t)((v - base) << 16 | (n & 0xffff)));
    for (size_t i = 0; i < n; i++) {
        struct qemu_plugin_insn *in = qemu_plugin_tb_get_insn(tb, i);
        uint32_t w = 0; qemu_plugin_insn_data(in, &w, 4);
        uint64_t off = qemu_plugin_insn_vaddr(in) - base;
        int kind = 0;
        if ((w & 0xfc000000u) == 0x94000000u) kind = 1;           /* bl */
        else if ((w & 0xfffffc1fu) == 0xd63f0000u) kind = 2;      /* blr */
        else if ((w & 0xfffffc1fu) == 0xd61f0000u) kind = 3;      /* br */
        if (kind)
            qemu_plugin_register_vcpu_insn_exec_cb(in, on_call, kind == 2 ? QEMU_PLUGIN_CB_R_REGS : QEMU_PLUGIN_CB_NO_REGS,
                                                   (void *)(uintptr_t)(off << 2 | kind));
        if (w == 0xd65f03c0u)                                      /* ret */
            qemu_plugin_register_vcpu_insn_exec_cb(in, on_ret, QEMU_PLUGIN_CB_NO_REGS, (void *)(uintptr_t)off);
    }
}

static uint64_t sc_a1[256], sc_a2[256], sc_a3[256]; static int64_t sc_num[256];
static void sys_in(qemu_plugin_id_t id, unsigned int vcpu, int64_t num, uint64_t a1, uint64_t a2,
                   uint64_t a3, uint64_t a4, uint64_t a5, uint64_t a6, uint64_t a7, uint64_t a8)
{
    sc_num[vcpu & 255] = num; sc_a1[vcpu & 255] = a1; sc_a2[vcpu & 255] = a2; sc_a3[vcpu & 255] = a3;
}
static void sys_ret(qemu_plugin_id_t id, unsigned int vcpu, int64_t num, int64_t ret)
{
    unsigned c = vcpu & 255;
    /* execmin=: Bun 1.4.6 maps the code page-rounded and read-only, then remaps a shorter executable prefix */
    if (base || !(sc_a3[c] & 4) || (execmin ? sc_a2[c] < execmin : sc_a2[c] != codesize)) return;
    if (num == 222 && ret > 0) base = (uint64_t)ret;            /* mmap */
    else if (num == 226 && ret == 0) base = sc_a1[c];          /* mprotect */
}

static void vcpu_init(qemu_plugin_id_t id, unsigned int vcpu)
{
    GArray *r = qemu_plugin_get_registers();
    for (guint i = 0; i < r->len; i++) {
        qemu_plugin_reg_descriptor *d = &g_array_index(r, qemu_plugin_reg_descriptor, i);
        if (!strcmp(d->name, "x9")) reg_x9[vcpu & 255] = d->handle;
    }
    g_array_free(r, TRUE);
}

static void dump(void)
{
    char p[600]; FILE *f;
    pthread_mutex_lock(&mu);
    snprintf(p, sizeof p, "%s.calls", outp); f = fopen(p, "w");
    for (size_t i = 0; i < calls.cap; i++) if (calls.t[i].n) {
        Ent *e = &calls.t[i];
        fprintf(f, "%" PRIx64 " %" PRIx64 " %c %" PRIu64 " %" PRIx64 "\n", e->a, e->b, (char)(e->c >> 56), e->n, e->c & 0xffffffffffffull);
    }
    fclose(f);
    snprintf(p, sizeof p, "%s.tbs", outp); f = fopen(p, "w");
    for (size_t i = 0; i < tbs.cap; i++) if (tbs.t[i].n) fprintf(f, "%" PRIx64 " %" PRIu64 " %" PRIu64 "\n", tbs.t[i].a, tbs.t[i].b, tbs.t[i].n);
    fclose(f);
    snprintf(p, sizeof p, "%s.entries", outp); f = fopen(p, "w");
    for (size_t i = 0; i < nstarts; i++) if (entries[i]) fprintf(f, "%zu %" PRIu64 "\n", i, entries[i]);
    fclose(f);
    snprintf(p, sizeof p, "%s.seq", outp); f = fopen(p, "wb"); fwrite(seq, 4, nseq, f); fclose(f);
    snprintf(p, sizeof p, "%s.info", outp); f = fopen(p, "w");
    fprintf(f, "base %" PRIx64 "\nseq %zu cap %zu\ntotal_insns %" PRIu64 "\n", base, nseq, seqcap, total_insns); fclose(f);
    pthread_mutex_unlock(&mu);
}
static void at_exit(qemu_plugin_id_t id, void *p) { dump(); }
static void *watch(void *x)
{
    char p[600]; snprintf(p, sizeof p, "%s.dump", outp);
    for (;;) { sleep(1); if (!access(p, F_OK)) { unlink(p); dump(); } }
    return 0;
}

QEMU_PLUGIN_EXPORT int qemu_plugin_install(qemu_plugin_id_t id, const qemu_info_t *info, int argc, char **argv)
{
    const char *sf = 0;
    for (int i = 0; i < argc; i++) {
        if (!strncmp(argv[i], "codesize=", 9)) codesize = strtoull(argv[i] + 9, 0, 0);
        else if (!strncmp(argv[i], "starts=", 7)) sf = argv[i] + 7;
        else if (!strncmp(argv[i], "out=", 4)) snprintf(outp, sizeof outp, "%s", argv[i] + 4);
        else if (!strncmp(argv[i], "execmin=", 8)) execmin = strtoull(argv[i] + 8, 0, 0);
        else if (!strncmp(argv[i], "seqcap=", 7)) seqcap = strtoull(argv[i] + 7, 0, 0);
    }
    if (!codesize || !sf || !outp[0]) { fprintf(stderr, "aotcalltrace: need codesize=,starts=,out=\n"); return -1; }
    FILE *f = fopen(sf, "rb"); if (!f) return -1;
    fseek(f, 0, SEEK_END); nstarts = ftell(f) / 4; fseek(f, 0, SEEK_SET);
    starts = malloc(nstarts * 4); if (fread(starts, 4, nstarts, f) != nstarts) return -1; fclose(f);
    entries = calloc(nstarts, 8); seq = malloc(seqcap * 4);
    qemu_plugin_register_vcpu_init_cb(id, vcpu_init);
    qemu_plugin_register_vcpu_tb_trans_cb(id, tb_trans);
    qemu_plugin_register_vcpu_syscall_cb(id, sys_in);
    qemu_plugin_register_vcpu_syscall_ret_cb(id, sys_ret);
    qemu_plugin_register_atexit_cb(id, at_exit, 0);
    pthread_t t; pthread_create(&t, 0, watch, 0);
    return 0;
}
