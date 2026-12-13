/* wine_audio.c -- berrry-wine's waveOut / DirectSound mixer in C.
 *
 * The rules are lib/_wine_audio.js (the JS mixer, still there for A/B as app
 * param audiomix=js), which follows wine-assembly's lib/host-audio.js: one
 * voice per waveOut handle (STREAM: queued buffers, WOM_DONE when the play
 * position passes a buffer's end) or per DirectSound buffer (a one-shot is
 * copied at Play; a looping buffer is a ring read live from guest memory as
 * it is mixed, so its play cursor is the mixer's read position). Every voice
 * and every MIDI synth (engine/midi.c) is mixed into one 44.1 kHz mono PCM16
 * stream.
 *
 * What differs from the JS mixer is where it runs. Here nothing waits for
 * the JS thread:
 *
 *   - the voice_* / wave_out_* imports are answered in C on whichever guest
 *     thread calls them (tools/wine/gen-bind.py routes them here while
 *     wine_audio_native is set), so a guest sound thread polling
 *     GetCurrentPosition / Unlock-ing its ring never makes a round trip to a
 *     JS thread that may be busy drawing;
 *   - a mixer thread (one per guest) keeps the output fed: every MIX_MS it
 *     reads the host's play position (BerrryHost.pcm_status), mixes 20 ms
 *     blocks up to that plus the lead, hands them to the host's ring
 *     (pcm_write), then completes WAVEHDRs and signals notification events;
 *   - the host's audio callback (AAudio, AVAudioSourceNode) only reads that
 *     ring: it never takes a lock of ours.
 *
 * JS keeps: starting/stopping it (env.wine.audio.start/stop, from
 * lib/_wine_audio.js), the stats, and MIDI's scheduling (lib/_wine_midi.js:
 * midiStream / MCI sequencer timing), which feeds timed events a horizon
 * ahead (env.wine.audio.midi / midiSysex / midiFlush); the synths render here.
 *
 * Signals from the mixer thread: an event (CALLBACK_EVENT, DirectSound
 * notifications) is set directly (wine_thr_set_event: the sync table's own
 * lock, never thread 0's instance lock); a window message (CALLBACK_WINDOW)
 * or a CALLBACK_FUNCTION runs guest code, so it is queued for thread 0's
 * next batch boundary (wine_thr_queue_wave_callback, kinds 2 and 0).
 *
 * Locks: A.m guards everything here. Taken by guest threads (an import), the
 * mixer thread (one block at a time) and the JS thread (stats, MIDI feed).
 * Nothing is called with it held that takes thread 0's lock; events and
 * queued callbacks are fired after it is released. Order: t0 -> A.m ->
 * (midi lock | wcb_m | W.lock).
 *
 * Guest memory is fixed at 512 MB (wine_env.c), so its base never moves;
 * it is still read through A.mem each time, never cached across an unbind.
 */
#include <errno.h>
#include <math.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "wine_bind.h"
#include "../berrry_host.h"
#include "../midi.h"

#define OUT_RATE 44100
#define BLOCK 882                 /* 20 ms */
#define ANCHORS 24
#define MAXV 96
#define MAXH 1024
#define MAXQ 256
#define MIX_MS 5
#define GAP_CAP_MS 200
#define WOM_DONE 0x3BD
#define M_STREAM 1
#define M_SNAP 2

_Atomic int wine_audio_native;

typedef struct { double o, p, e, s; } Anchor;
typedef struct { uint32_t off, h; } NEnt;

typedef struct {
    uint32_t id;                  /* 0: free slot */
    int rate, ch, bits, fb, freq;
    float gain, pan;
    int mode, live;
    double pos;                   /* source frame being mixed */
    Anchor an[ANCHORS];
    int an_n;
    /* stream: mono floats at the source rate, data[0] = frame `base` */
    float *data;
    int64_t base, len, cap;
    uint64_t bytes_written;
    int paused;
    uint32_t paused_pos;
    /* snapshot */
    int playing, loop;
    uint32_t ring_ptr, ring_len, size, start;
    float *shot;
    int64_t shot_n;
    uint8_t *shadow;
    uint32_t shadow_len;
    int64_t lap_frames, lap_seen;
    int lap_changed, refills, streaming, wc_set;
    int64_t wc_at;
    double wc_ms;                 /* when the guest last read the cursor */
    double ahead;                 /* frames the reported cursor runs ahead of pos */
    double pos_ms, last_cur;      /* A/B gplerp: when pos last moved, last cursor reported */
    /* IDirectSoundNotify */
    NEnt *nent;
    int nn, n_set, n_active, n_loop;
    uint32_t n_size, n_start;
    int64_t n_last;
    /* waveOut callback registration */
    int wave, reg_type;
    uint32_t reg_cb, reg_inst;
    /* IDirectSound3DBuffer, stored and read back */
    int32_t sp[16];
    uint16_t sp_set;
} Voice;

typedef struct { uint32_t handle, wa, ga, cb, inst; uint64_t due; int type, used; } Hdr;

typedef struct { double f; uint8_t synth, st, d1, d2; uint16_t n; uint8_t *sx; } MEv;

/* What one call signals once A.m is released. */
typedef struct { uint32_t ev[64]; int nev; } Out;

static struct {
    pthread_mutex_t m;
    pthread_mutex_t wm;           /* the mixer's sleep (cv, kick) */
    pthread_cond_t cv;
    int kick;
    pthread_t th;
    int th_on, stop;
    /* configuration (env.wine.audio.start) */
    int on, margin_ms, cursor_heard, ahead_on;
    int gp_lerp;                  /* start({gplerp: 0}): the stepped cursor, for A/B */
    double cap_sec;
    /* the guest */
    struct w2c_host *h0;
    wasm_rt_shared_memory_t *mem;
    Voice v[MAXV];
    uint32_t next_id;
    Hdr hd[MAXH];
    int nh;
    int32_t listener[16];
    uint16_t listener_set;
    /* clock */
    int started, want_out, out_on, out_failed;
    char err[96];
    double clk_frames, clk_ms, clk_lead, clk_last, dev_base;
    uint64_t written;
    double gap_env, last_cycle;
    /* capture */
    int16_t *cap;
    int64_t cap_len, cap_n;
    /* MIDI events fed by lib/_wine_midi.js, ascending frame */
    MEv *mq;
    int mq_n, mq_cap;
    uint32_t midi_live;           /* bit id: the synth has voices */
    double midi_energy;
    uint64_t midi_audible, midi_rendered, midi_events;
    /* callbacks the thread-0 queue had no room for yet */
    uint32_t wq[MAXQ][6];
    int wq_n;
    /* scratch */
    float acc[BLOCK], mbuf[BLOCK];
    int16_t pcm[BLOCK];
    float *tmp;
    int tmp_cap;
    struct { uint64_t blocks, underruns, starved, writes, write_err, late, late_bytes, stale, lead_n;
             double mix_ms, mix_max, lead_sum, gap_max; } st;
    struct { uint64_t underruns, skipped, starved, late, late_bytes, write_err, pumps, stale, ring_blocks,
             gaps40, gaps70, gaps150; double gap_max;
             /* worst time per part of a mixer cycle (a long gap's cause) */
             double ph_sleep, ph_lock, ph_status, ph_work, ph_fire;
             /* a late rewrite: how far the mix was past the first changed
              * byte, and how long since the guest read the cursor (ms) */
             double late_lag, late_age, ahead_ms; } tot;
    struct { uint64_t wave_opens, wave_writes, wave_bytes, wom_done, plays, notifies, last_wave_out, get_pos, unlocks; } cnt;
    uint64_t starved_total;
} A = { .m = PTHREAD_MUTEX_INITIALIZER, .wm = PTHREAD_MUTEX_INITIALIZER, .cv = PTHREAD_COND_INITIALIZER, .next_id = 0x0B0001 };

/* A trace of a looping ring's traffic, the last TRN events (env.wine.audio
 * .trace(), winetest param nfstrace=1 dumps it after each late rewrite):
 * "ms P<tid> playByte writeByte cpu" for GetCurrentPosition, "U<tid> ptr
 * len cpu" for an Unlock (cpu: the guest thread's CPU time, 0.1 ms), "L-1
 * writeFrame mixFrame bytes" for a late rewrite. A.m held. */
#define TRN 256
static struct { double t; char op; int tid; uint32_t a, b, c; } TR[TRN];
static unsigned tr_n;
static void tr(char op, int tid, uint32_t a, uint32_t b, uint32_t c);
static double now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static uint32_t cpu01(void) {   /* this thread's CPU time, 0.1 ms */
    struct timespec t; clock_gettime(CLOCK_THREAD_CPUTIME_ID, &t);
    return (uint32_t)(t.tv_sec * 10000 + t.tv_nsec / 100000);
}
static void tr(char op, int tid, uint32_t a, uint32_t b, uint32_t c) {
    unsigned i = tr_n++ % TRN;
    TR[i].t = now_ms(); TR[i].op = op; TR[i].tid = tid; TR[i].a = a; TR[i].b = b; TR[i].c = c;
}
static uint8_t *gm(uint32_t p, uint64_t len) {
    wasm_rt_shared_memory_t *m = A.mem;
    if (!m || (uint64_t)p + len > m->size) return NULL;
    return (uint8_t *)m->data + p;
}
static uint32_t rd32(const uint8_t *p) { uint32_t v; memcpy(&v, p, 4); return v; }

static Voice *vfind(uint32_t id) {
    if (!id) return NULL;
    for (int i = 0; i < MAXV; i++) if (A.v[i].id == id) return &A.v[i];
    return NULL;
}
static int live_count(void) {
    int n = 0;
    for (int i = 0; i < MAXV; i++) if (A.v[i].id && A.v[i].live) n++;
    return n;
}

/* ---- the clock ------------------------------------------------------------ */
static void wake_mixer(void);
static void start_out(void) {
    if (A.started || !A.mem) return;
    A.started = 1;
    A.clk_ms = now_ms();
    A.clk_frames = 0; A.clk_last = 0; A.clk_lead = 0; A.written = 0; A.dev_base = -1;
    A.gap_env = 0; A.last_cycle = 0;
    const BerrryHost *host = berrry_engine_host();
    A.want_out = host && host->pcm_open && host->pcm_write && host->pcm_status;
    A.out_on = 0; A.out_failed = 0;
    snprintf(A.err, sizeof A.err, "%s", A.want_out ? "" : "no output");
    wake_mixer();
}
/* What the output is playing now, in output frames: its last report run
 * forward on the wall clock (the wall clock alone without an output). */
static double raw_played(void) {
    if (!A.started) return 0;
    return A.clk_frames + (now_ms() - A.clk_ms) * OUT_RATE / 1000.0;
}
static double played(void) {
    double p = raw_played();
    if (p > (double)A.written) p = (double)A.written;
    if (p < A.clk_last) p = A.clk_last;
    return A.clk_last = p;
}
/* How far past the output's clock the mix is kept: the output's own lead
 * (Android's AAudio pulls ahead of what it plays) plus a margin over the
 * mixer thread's wakeups. app param audiolead=MS fixes the margin. */
static double lead_frames(void) {
    double margin;
    if (A.margin_ms > 0) margin = A.margin_ms * OUT_RATE / 1000.0;
    else {
        margin = (A.gap_env + 15) * OUT_RATE / 1000.0;
        if (margin < 2 * BLOCK) margin = 2 * BLOCK;
    }
    return A.clk_lead + margin;
}

/* ---- voices --------------------------------------------------------------- */
static uint32_t vopen(uint32_t rate, uint32_t ch, uint32_t bits) {
    start_out();
    for (int i = 0; i < MAXV; i++) {
        Voice *v = &A.v[i];
        if (v->id) continue;
        memset(v, 0, sizeof *v);
        v->id = A.next_id++;
        v->rate = rate ? (int)rate : 22050;
        v->ch = ch ? (int)ch : 1;
        v->bits = bits ? (int)bits : 16;
        v->fb = v->ch * (v->bits >> 3);
        if (v->fb < 1) v->fb = 1;
        v->freq = v->rate;
        v->gain = 1;
        return v->id;
    }
    return 0;
}

/* Source frame heard at output frame P, from the per-block anchors. */
static double src_at(Voice *v, double P) {
    int n = v->an_n;
    if (!n) return v->pos;
    if (P < v->an[0].o) return v->an[0].p;
    for (int i = n - 1; i >= 0; i--) {
        Anchor *x = &v->an[i];
        if (x->o <= P) { double q = x->p + (P - x->o) * x->s; return q < x->e ? q : x->e; }
    }
    return v->an[0].p;
}
/* A looping ring's cursor is the mixer's read position (lib/_wine_audio.js
 * ringCursor), plus v->ahead; everything else is on the heard clock.
 *
 * ahead: the guest refills from play + 15 ms (the WAT's write cursor), so a
 * feeder that stops for longer than that between reading the cursor and
 * writing lands behind the mixer (a late rewrite: the old lap is heard).
 * NFS II SE's sound thread mixes its music itself and on the A142 takes
 * ~75 ms of CPU for some blocks (measured: thread CPU time = wall time,
 * the guest EIP all over its own code), where a Pentium took a few. The JS
 * mixer hid it by freezing with the JS thread. So a late rewrite moves the
 * reported cursor ahead of the read by the lag it saw plus 20 ms (capped at
 * 150 ms and a quarter ring), and the guest then writes that much further
 * ahead of what is mixed: one glitch, then none, and no added latency on a
 * device whose feeder keeps up. Notifications follow the same cursor. */
#define AHEAD_MAX_MS 150
static double ring_cursor(Voice *v) {
    if (v->loop && !A.cursor_heard && A.gp_lerp) {
        /* The read position moves a block (20 ms) at a time, and a cursor
         * that steps like that slowly sends NFS II SE's sound thread into
         * mixing for seconds at a time (A142, measured: its thread CPU climbed
         * from 25% to 100% over 90 s, with 1.5 s runs between two cursor reads,
         * holding the critical section the render thread then spun on: 12
         * presents/s down to 1-3). The JS mixer's slow round trip hid it. So
         * interpolate between steps by the clock, never past one block and
         * never backwards: 9.7 presents/s for the whole run, sound thread
         * flat at 35%. */
        double e = (now_ms() - v->pos_ms) * v->freq / 1000.0, blk = BLOCK * v->freq / (double)OUT_RATE;
        double c = v->pos + v->ahead + (e < 0 ? 0 : e > blk ? blk : e);
        if (c < v->last_cur && v->last_cur - c < blk * 2) c = v->last_cur;
        v->last_cur = c;
        return c;
    }
    if (v->loop && !A.cursor_heard) return v->pos + v->ahead;
    return src_at(v, played());
}
static uint32_t get_pos(Voice *v) {
    if (!v) return 0;
    if (v->mode == M_STREAM) {
        if (v->paused) return v->paused_pos;
        double b = floor(src_at(v, played())) * v->fb;
        if (b < 0) return 0;
        return b > (double)v->bytes_written ? (uint32_t)v->bytes_written : (uint32_t)b;
    }
    if (v->mode == M_SNAP) {
        if (!v->size) return 0;
        double cur = ring_cursor(v), f = floor(cur) * v->fb;
        if (v->loop) { v->wc_at = (int64_t)floor(cur + v->freq * 0.015); v->wc_set = 1; v->wc_ms = now_ms(); }
        return v->loop ? (uint32_t)fmod(f, (double)v->size) : (uint32_t)(f < v->size ? f : v->size);
    }
    return (uint32_t)v->bytes_written;
}

static void decode(Voice *v, const uint8_t *u8, int64_t frames, float *dst) {
    int64_t i;
    if (v->bits == 8) {
        if (v->ch == 1) for (i = 0; i < frames; i++) dst[i] = (u8[i] - 128) * 0.0078125f;
        else for (i = 0; i < frames; i++, u8 += v->fb) dst[i] = (u8[0] + u8[1] - 256) * 0.00390625f;
    } else {
        for (i = 0; i < frames; i++, u8 += v->fb) {
            int s = (int16_t)(u8[0] | u8[1] << 8);
            if (v->ch > 1) s = (s + (int16_t)(u8[2] | u8[3] << 8)) / 2;
            dst[i] = s * 0.000030517578125f;
        }
    }
}

static void notify_pump(Out *o);
static void notify_stop(Voice *v, Out *o);
static void stop_voice(Voice *v, Out *o) {
    if (v->nent && v->n_active) notify_stop(v, o);
    v->playing = 0; v->an_n = 0;
    free(v->shot); v->shot = NULL; v->shot_n = 0;
    if (v->mode == M_STREAM) {
        free(v->data); v->data = NULL;
        v->base = v->len = v->cap = 0; v->pos = 0; v->bytes_written = 0;
        v->paused = 0; v->paused_pos = 0;
    }
    v->live = 0;
}
static void free_voice(Voice *v) {
    free(v->data); free(v->shot); free(v->shadow); free(v->nent);
    memset(v, 0, sizeof *v);
}

/* ---- STREAM (waveOut, voice_write_stream) ---------------------------------- */
static void write_stream(Voice *v, uint32_t ptr, uint32_t len) {
    if (!v || !len) return;
    if (v->mode != M_STREAM) { v->mode = M_STREAM; v->an_n = 0; }
    int64_t frames = len / (uint32_t)v->fb;
    const uint8_t *src = gm(ptr, (uint64_t)frames * v->fb);
    if (!src || !frames) return;
    if (v->len + frames > v->cap) {
        /* Drop what has been heard before growing. */
        double h = src_at(v, played());
        int64_t keep = (int64_t)floor(v->pos < h ? v->pos : h) - v->base;
        if (keep < 0) keep = 0;
        if (v->paused) {
            int64_t pk = (int64_t)(v->paused_pos / (uint32_t)v->fb) - v->base;
            if (pk < 0) pk = 0;
            if (pk < keep) keep = pk;
        }
        if (keep > v->len) keep = v->len;
        int64_t cap = (v->len - keep + frames) * 2;
        if (cap < 4096) cap = 4096;
        float *d = malloc((size_t)cap * sizeof(float));
        if (!d) return;
        if (v->data && v->len > keep) memcpy(d, v->data + keep, (size_t)(v->len - keep) * sizeof(float));
        free(v->data);
        v->data = d; v->cap = cap; v->base += keep; v->len -= keep;
    }
    decode(v, src, frames, v->data + v->len);
    v->len += frames;
    /* Whole frames: a WAVEHDR's end must be reachable by the play position. */
    v->bytes_written += (uint64_t)frames * v->fb;
    v->live = 1;
}

/* ---- SNAPSHOT (DirectSound buffers) ---------------------------------------- */
static void late_check(Voice *v, uint32_t ptr, uint32_t len);
static void notify_start(Voice *v, uint32_t size, uint32_t off, int loop);
static void play_ring(Voice *v, uint32_t ptr, uint32_t len, uint32_t start_off, int loop) {
    if (!v) return;
    v->mode = M_SNAP;
    if (loop == 2) {
        /* Unlock of a playing looping ring: the mixer reads the ring from
         * guest memory as it goes, so the new bytes are picked up already. */
        if (v->loop && v->playing) { late_check(v, ptr, len); v->ring_ptr = ptr; v->ring_len = len; v->refills++; }
        return;
    }
    uint32_t off = start_off > len ? len : start_off;
    off -= off % (uint32_t)v->fb;
    v->an_n = 0;
    if (loop) {
        v->loop = 1; v->ring_ptr = ptr; v->ring_len = len;
        free(v->shot); v->shot = NULL; v->shot_n = 0;
        if (v->shadow_len != len) { free(v->shadow); v->shadow = calloc(len ? len : 1, 1); v->shadow_len = v->shadow ? len : 0; }
        else memset(v->shadow, 0, len);
        v->lap_frames = 0; v->refills = 0; v->lap_seen = 0; v->lap_changed = 0; v->streaming = 0; v->wc_set = 0;
        v->size = len; v->start = off; v->pos = (double)(off / (uint32_t)v->fb);
        v->ahead = 0; v->last_cur = 0; v->pos_ms = now_ms();
    } else {
        /* A one-shot plays off..end: copy it now (the guest may rewrite it). */
        v->loop = 0; v->size = len - off; v->start = off;
        int64_t frames = v->size / (uint32_t)v->fb;
        free(v->shot);
        v->shot = frames ? malloc((size_t)frames * sizeof(float)) : NULL;
        const uint8_t *src = gm(ptr + off, (uint64_t)frames * v->fb);
        if (v->shot && src) decode(v, src, frames, v->shot);
        else if (v->shot) memset(v->shot, 0, (size_t)frames * sizeof(float));
        v->shot_n = v->shot ? frames : 0;
        v->pos = 0;
    }
    v->playing = v->size > 0;
    A.cnt.plays++;
    if (v->playing) v->live = 1;
    notify_start(v, len, off, !!loop);
}
/* A rewrite of ring bytes the mixer has already taken (lib/_wine_audio.js
 * lateCheck): counted in bytes that differ from what was mixed. */
static void late_check(Voice *v, uint32_t ptr, uint32_t len) {
    if (!v->shadow || v->shadow_len != len || ptr != v->ring_ptr || !len) return;
    int fb = v->fb;
    int64_t fr = len / (uint32_t)fb;
    int64_t w = (int64_t)floor(ring_cursor(v) + v->freq * 0.015);
    if (v->wc_set && v->wc_at < w) w = v->wc_at;
    int64_t m = (int64_t)floor(v->pos);
    if (m <= w || !fr) return;
    const uint8_t *u8 = gm(ptr, len);
    if (!u8) return;
    uint64_t n = 0;
    int64_t f = w % fr, span = m - w < fr ? m - w : fr, first = -1;
    for (int64_t k = 0; k < span; k++) {
        const uint8_t *a = u8 + f * fb, *b = v->shadow + f * fb;
        for (int c = 0; c < fb; c++) if (a[c] != b[c]) { n++; if (first < 0) first = k; }
        if (++f == fr) f = 0;
    }
    if (n) {
        tr('L', -1, (uint32_t)(w % fr), (uint32_t)(m % fr), (uint32_t)n);
        A.st.late++; A.st.late_bytes += n; A.tot.late++; A.tot.late_bytes += n;
        double lag = (double)(m - w - first) * 1000 / v->freq, age = v->wc_set ? now_ms() - v->wc_ms : -1;
        if (lag > A.tot.late_lag) A.tot.late_lag = lag;
        if (A.ahead_on && v->loop && !A.cursor_heard) {
            double cap = v->freq * AHEAD_MAX_MS / 1000.0, want = (lag + 20) * v->freq / 1000.0;
            if (cap > fr / 4.0) cap = fr / 4.0;
            if (want > cap) want = cap;
            if (want > v->ahead) v->ahead = want;
            double ms = v->ahead * 1000 / v->freq;
            if (ms > A.tot.ahead_ms) A.tot.ahead_ms = ms;
        }
        if (age > A.tot.late_age) A.tot.late_age = age;
    }
}
/* A ring block about to be mixed that is what was mixed there one lap ago
 * and not silence, in a ring the guest streams into (a diagnostic). */
static void stale_check(Voice *v, const uint8_t *rp, int64_t fr, int64_t i0, int64_t n) {
    const uint8_t *sh = v->shadow;
    int fb = v->fb, quiet = 1;
    int64_t same = 0;
    for (int64_t j = 0, x = i0 % fr; j < n; j++) {
        int eq = 1;
        const uint8_t *a = rp + x * fb, *b = sh + x * fb;
        for (int c = 0; c < fb; c++) {
            if (a[c] != b[c]) eq = 0;
            if (a[c] != 0 && !(v->bits == 8 && a[c] == 128)) quiet = 0;
        }
        if (eq) same++;
        if (++x == fr) x = 0;
    }
    int old = same * 2 > n;
    if (!old) v->lap_changed++;
    v->lap_seen += n;
    if (v->lap_seen >= fr) { v->streaming = v->lap_changed > 0; v->lap_seen = 0; v->lap_changed = 0; }
    if (!v->streaming) return;
    A.tot.ring_blocks++;
    if (!quiet && old) { A.st.stale++; A.tot.stale++; }
}
static int is_playing(Voice *v, Out *o) {
    notify_pump(o);
    if (!v) return 0;
    if (v->nent && v->n_active) return 1;
    if (v->mode == M_SNAP) {
        if (!v->playing) return 0;
        if (v->loop) return 1;
        if (floor(src_at(v, played())) * v->fb < v->size) return 1;
        v->playing = 0;
        return 0;
    }
    return v->len > 0 && src_at(v, played()) < (double)(v->base + v->len) ? 1 : 0;
}

/* ---- notification positions (IDirectSoundNotify) --------------------------- */
static uint32_t notify_set(Voice *v, uint32_t ptr, uint32_t count, uint32_t size, Out *o) {
    if (!v) return 0x80070057u;
    notify_pump(o);
    if (v->playing) return 0x88780032u;              /* DSERR_INVALIDCALL while playing */
    if (!size || count > 100000 || (count && (!ptr || !gm(ptr, (uint64_t)count * 8)))) return 0x80070057u;
    NEnt *e = count ? malloc(count * sizeof *e) : NULL;
    if (count && !e) return 0x8007000Eu;
    const uint8_t *u8 = count ? gm(ptr, (uint64_t)count * 8) : NULL;
    for (uint32_t i = 0; i < count; i++) {
        uint32_t off = rd32(u8 + i * 8), h = rd32(u8 + i * 8 + 4);
        if (!h || (h & 0x80000000u) || (off != 0xFFFFFFFFu && off >= size)) { free(e); return 0x80070057u; }
        e[i].off = off; e[i].h = h;
    }
    free(v->nent);
    v->nent = e; v->nn = (int)count; v->n_set = 1;
    v->n_size = size; v->n_active = 0; v->n_last = 0; v->n_start = 0; v->n_loop = 0;
    return 0;
}
static void notify_start(Voice *v, uint32_t size, uint32_t off, int loop) {
    if (!v->n_set || !v->nn) return;
    v->n_size = size; v->n_start = off; v->n_loop = loop; v->n_last = (int64_t)off - 1; v->n_active = 1;
}
static void sig(Out *o, uint32_t h) { if (o->nev < 64) o->ev[o->nev++] = h; }
static int64_t notify_pos(Voice *v) {
    int64_t f = (int64_t)floor(ring_cursor(v)) * v->fb;
    if (v->n_loop) return f;
    int64_t room = (int64_t)v->n_size - v->n_start;
    return v->n_start + (f < room ? f : room);
}
static int64_t fdiv(int64_t a, int64_t b) { int64_t q = a / b; return (a % b != 0 && (a < 0) != (b < 0)) ? q - 1 : q; }
static void notify_pump(Out *o) {
    for (int i = 0; i < MAXV; i++) {
        Voice *v = &A.v[i];
        if (!v->id || !v->live || !v->nent || !v->n_active) continue;
        int64_t end = notify_pos(v);
        if (end < v->n_last) end = v->n_last;
        for (int j = 0; j < v->nn; j++) {
            NEnt *it = &v->nent[j];
            if (it->off == 0xFFFFFFFFu) continue;
            int crossed = v->n_loop
                ? fdiv(end - it->off, v->n_size) > fdiv(v->n_last - it->off, v->n_size)
                : v->n_last < (int64_t)it->off && end >= (int64_t)it->off;
            if (crossed) { sig(o, it->h); A.cnt.notifies++; }
        }
        v->n_last = end;
        if (!v->n_loop && end >= (int64_t)v->n_size) {
            v->n_active = 0; v->playing = 0;
            for (int j = 0; j < v->nn; j++) if (v->nent[j].off == 0xFFFFFFFFu) sig(o, v->nent[j].h);
        }
    }
}
static void notify_stop(Voice *v, Out *o) {
    if (!v->nent) return;
    int was = v->n_active;
    notify_pump(o);
    if (!was || v->n_active) for (int j = 0; j < v->nn; j++) if (v->nent[j].off == 0xFFFFFFFFu) sig(o, v->nent[j].h);
    v->n_active = 0;
}

/* ---- WAVEHDR completion (WOM_DONE) ----------------------------------------- */
static void queue_cb(uint32_t k, uint32_t a, uint32_t b, uint32_t c, uint32_t d, uint32_t e) {
    if (A.wq_n >= MAXQ) return;
    uint32_t *q = A.wq[A.wq_n++];
    q[0] = k; q[1] = a; q[2] = b; q[3] = c; q[4] = d; q[5] = e;
}
static void complete_hdr(Hdr *h, Out *o) {
    h->used = 0;
    uint8_t *f = gm(h->wa + 16, 4);
    if (!f) return;
    uint32_t flags = rd32(f);
    if (!(flags & 0x10)) return;                    /* not WHDR_INQUEUE any more */
    A.cnt.wom_done++;
    flags = (flags | 1) & ~0x10u;                   /* WHDR_DONE, clear WHDR_INQUEUE */
    __atomic_store_n((uint32_t *)(void *)f, flags, __ATOMIC_RELEASE);
    if (h->type == 5 && h->cb) sig(o, h->cb);
    else if (h->type == 1 && h->cb) queue_cb(2, h->cb, WOM_DONE, h->handle, h->ga, 0);
    else if (h->type == 3 && h->cb) queue_cb(0, h->handle, h->ga, h->cb, h->inst, 0);
}
static void compact_hdrs(void) {
    int j = 0;
    for (int i = 0; i < A.nh; i++) if (A.hd[i].used) A.hd[j++] = A.hd[i];
    A.nh = j;
}
static void pump_headers(Out *o) {
    int any = 0;
    for (int i = 0; i < A.nh; i++) {
        Hdr *h = &A.hd[i];
        if (!h->used) continue;
        Voice *v = vfind(h->handle);
        if (!v || v->paused) continue;
        if (get_pos(v) >= h->due) { complete_hdr(h, o); any = 1; }
    }
    if (any) compact_hdrs();
}
static int has_headers(uint32_t handle) {
    for (int i = 0; i < A.nh; i++) if (A.hd[i].used && A.hd[i].handle == handle) return 1;
    return 0;
}

/* ---- MIDI ------------------------------------------------------------------- */
static void mq_remove(int i) {
    free(A.mq[i].sx);
    memmove(&A.mq[i], &A.mq[i + 1], (size_t)(A.mq_n - i - 1) * sizeof(MEv));
    A.mq_n--;
}
static void mq_add(double f, int synth, uint32_t msg, const uint8_t *sx, size_t n) {
    if (synth < 1 || synth > 31) return;
    if (A.mq_n == A.mq_cap) {
        int cap = A.mq_cap ? A.mq_cap * 2 : 1024;
        if (cap > 65536) return;
        MEv *q = realloc(A.mq, (size_t)cap * sizeof(MEv));
        if (!q) return;
        A.mq = q; A.mq_cap = cap;
    }
    /* After every event at or before f: equal frames keep their order. */
    int i = A.mq_n;
    while (i > 0 && A.mq[i - 1].f > f) i--;
    memmove(&A.mq[i + 1], &A.mq[i], (size_t)(A.mq_n - i) * sizeof(MEv));
    MEv *e = &A.mq[i];
    memset(e, 0, sizeof *e);
    e->f = f; e->synth = (uint8_t)synth;
    e->st = msg & 255; e->d1 = msg >> 8 & 127; e->d2 = msg >> 16 & 127;
    if (sx && n) { e->sx = malloc(n); if (e->sx) { memcpy(e->sx, sx, n); e->n = (uint16_t)(n > 65535 ? 65535 : n); } }
    A.mq_n++;
    A.midi_events++;
}
static void midi_apply(MEv *e) {
    if (e->sx) berrry_midi_sysex(e->synth, e->sx, e->n);
    else if (e->st >= 0x80 && e->st <= 0xEF) berrry_midi_send(e->synth, e->st, e->d1, e->d2);
    A.midi_live |= 1u << e->synth;
}
/* Render every synth into mbuf for output frames P0..P0+BLOCK, split at its
 * events' frames. 1 if anything was rendered. */
static int midi_mix(double P0) {
    double end = P0 + BLOCK;
    int any = 0, n_due = 0;
    while (n_due < A.mq_n && A.mq[n_due].f < end) n_due++;
    if (!A.midi_live && !n_due) return 0;
    memset(A.mbuf, 0, sizeof A.mbuf);
    for (int s = 1; s < 32; s++) {
        int has = (A.midi_live >> s) & 1, off = 0;
        for (int i = 0; i < n_due; i++) if (A.mq[i].synth == s) { has = 1; break; }
        if (!has) continue;
        for (int i = 0; i < n_due; i++) {
            MEv *e = &A.mq[i];
            if (e->synth != s) continue;
            double kf = floor(e->f - P0);
            int k = kf < 0 ? 0 : kf > BLOCK ? BLOCK : (int)kf;
            if (k > off) {
                if ((A.midi_live >> s) & 1) {
                    int act = berrry_midi_render(s, A.mbuf + off, k - off);
                    A.midi_rendered += (uint64_t)(k - off);
                    any = 1;
                    if (!act) A.midi_live &= ~(1u << s);
                }
                off = k;
            }
            midi_apply(e);
        }
        if (off < BLOCK && ((A.midi_live >> s) & 1)) {
            int act = berrry_midi_render(s, A.mbuf + off, BLOCK - off);
            A.midi_rendered += (uint64_t)(BLOCK - off);
            any = 1;
            if (!act) A.midi_live &= ~(1u << s);
        }
    }
    for (int i = 0; i < n_due; i++) free(A.mq[i].sx);
    if (n_due) { memmove(A.mq, A.mq + n_due, (size_t)(A.mq_n - n_due) * sizeof(MEv)); A.mq_n -= n_due; }
    if (!any) return 0;
    double sum = 0;
    for (int j = 0; j < BLOCK; j++) {
        float x = A.mbuf[j];
        A.acc[j] += x;
        sum += (double)x * x;
        if (x > 1e-4f || x < -1e-4f) A.midi_audible++;
    }
    A.midi_energy += sum;
    return 1;
}

/* ---- the mixer ---------------------------------------------------------------- */
static void push_anchor(Voice *v, double o, double p, double e, double s) {
    if (v->an_n == ANCHORS) { memmove(v->an, v->an + 1, (ANCHORS - 1) * sizeof(Anchor)); v->an_n--; }
    Anchor *a = &v->an[v->an_n++];
    a->o = o; a->p = p; a->e = e; a->s = s;
}
static void mix_voice(Voice *v, double P0) {
    double step = (double)v->freq / OUT_RATE, pos = v->pos, p0 = pos;
    float g = v->gain;
    int k = 0;
    if (g <= 0 || step <= 0) return;
    if (v->mode == M_STREAM) {
        if (v->paused || !v->data) return;
        int64_t base = v->base, last = base + v->len - 1;
        if (pos > (double)last) return;
        const float *d = v->data;
        for (; k < BLOCK; k++) {
            int64_t i = (int64_t)pos;
            if (i > last) break;
            float f = (float)(pos - i), a = d[i - base], b = i < last ? d[i + 1 - base] : a;
            A.acc[k] += (a + (b - a) * f) * g;
            pos += step;
        }
        /* Ran dry mid-block: the program did not queue its next buffer in time. */
        if (k < BLOCK && k > 0) { A.st.starved++; A.starved_total++; A.tot.starved++; }
        if (pos > (double)(last + 1)) pos = (double)(last + 1);
    } else if (v->mode == M_SNAP && v->playing) {
        if (!v->loop) {
            const float *s = v->shot;
            int64_t n = v->shot_n;
            if (pos >= (double)n) return;
            for (; k < BLOCK; k++) {
                int64_t i = (int64_t)pos;
                if (i >= n) break;
                float f = (float)(pos - i), a = s[i], b = i + 1 < n ? s[i + 1] : a;
                A.acc[k] += (a + (b - a) * f) * g;
                pos += step;
            }
            if (pos > (double)n) pos = (double)n;
        } else {
            /* A looping ring is read live from guest memory. */
            int64_t fr = v->ring_len / (uint32_t)v->fb;
            const uint8_t *rp = gm(v->ring_ptr, v->ring_len);
            if (!fr || !rp) return;
            int64_t i0 = (int64_t)floor(pos);
            int need = (int)ceil(pos - i0 + BLOCK * step) + 2;
            if (A.tmp_cap < need) {
                float *t = realloc(A.tmp, (size_t)need * 2 * sizeof(float));
                if (!t) return;
                A.tmp = t; A.tmp_cap = need * 2;
            }
            if (v->shadow && v->refills && v->lap_frames >= fr) stale_check(v, rp, fr, i0, need - 2);
            v->lap_frames += need - 2;
            for (int j = 0, x = (int)(i0 % fr); j < need; x = 0) {
                int run = need - j < fr - x ? need - j : (int)(fr - x);
                decode(v, rp + (int64_t)x * v->fb, run, A.tmp + j);
                /* What this block heard of the ring, for the late-write check. */
                if (v->shadow) memcpy(v->shadow + (int64_t)x * v->fb, rp + (int64_t)x * v->fb, (size_t)run * v->fb);
                j += run;
            }
            double rel = pos - i0;
            for (; k < BLOCK; k++) {
                int i = (int)rel;
                float f = (float)(rel - i), a = A.tmp[i];
                A.acc[k] += (a + (A.tmp[i + 1] - a) * f) * g;
                rel += step;
            }
            pos = i0 + rel;
            /* Keep the unwrapped position small without changing the cursor. */
            if (pos > (double)fr * 1024) {
                double w = floor(pos / fr) * fr;
                pos -= w; p0 -= w;
                for (int a = 0; a < v->an_n; a++) { v->an[a].p -= w; v->an[a].e -= w; }
                if (v->wc_set) v->wc_at -= (int64_t)w;
                v->last_cur -= w;
            }
        }
    } else return;
    push_anchor(v, P0, p0, pos, step);
    if (pos != v->pos) v->pos_ms = now_ms();
    v->pos = pos;
}
/* One block into A.pcm at output frame A.written. */
static void mix_block(void) {
    double t = now_ms();
    int any = 0;
    memset(A.acc, 0, sizeof A.acc);
    for (int i = 0; i < MAXV; i++) if (A.v[i].id && A.v[i].live) { mix_voice(&A.v[i], (double)A.written); any = 1; }
    if (midi_mix((double)A.written)) any = 1;
    if (any) {
        for (int i = 0; i < BLOCK; i++) {
            float s = A.acc[i];
            A.pcm[i] = s >= 1 ? 32767 : s <= -1 ? -32768 : (int16_t)(s * 32767);
        }
    } else memset(A.pcm, 0, sizeof A.pcm);
    if (A.cap) {
        int64_t room = A.cap_len - A.cap_n;
        if (room > BLOCK) room = BLOCK;
        if (room > 0) { memcpy(A.cap + A.cap_n, A.pcm, (size_t)room * 2); A.cap_n += room; }
    }
    A.written += BLOCK;
    double dt = now_ms() - t;
    A.st.blocks++; A.st.mix_ms += dt;
    if (dt > A.st.mix_max) A.st.mix_max = dt;
}
/* Retire voices with nothing left to play. */
static void prune(void) {
    for (int i = 0; i < MAXV; i++) {
        Voice *v = &A.v[i];
        if (!v->id || !v->live) continue;
        if (v->mode == M_SNAP && v->playing && !v->loop && v->pos >= (double)v->shot_n &&
            floor(src_at(v, played())) * v->fb >= v->size && !(v->nent && v->n_active)) v->playing = 0;
        int idle = v->mode == M_STREAM
            ? !v->len || (v->pos >= (double)(v->base + v->len) && src_at(v, played()) >= (double)(v->base + v->len) && !has_headers(v->id))
            : !v->playing && !(v->nent && v->n_active);
        if (idle) v->live = 0;
    }
}

/* Fire what a call collected, A.m released. */
static void fire(Out *o) {
    struct w2c_host *h = A.h0;
    if (h) for (int i = 0; i < o->nev; i++) wine_thr_set_event(h, o->ev[i]);
    o->nev = 0;
}
/* Hand queued callbacks to thread 0 (its batch-boundary queue). A.m held. */
static void flush_cbs(void) {
    int i = 0;
    while (i < A.wq_n && wine_thr_queue_wave_callback(A.wq[i])) i++;
    if (i) { memmove(A.wq, A.wq + i, (size_t)(A.wq_n - i) * sizeof A.wq[0]); A.wq_n -= i; }
}

static void *mixer_main(void *arg) {
    (void)arg;
    const BerrryHost *host = berrry_engine_host();
    if (host && host->pcm_thread_begin) host->pcm_thread_begin();
    pthread_mutex_lock(&A.m);
    while (!A.stop) {
        if (!A.started || !A.mem) {
            pthread_mutex_unlock(&A.m);
            pthread_mutex_lock(&A.wm);
            if (!A.kick) pthread_cond_wait(&A.cv, &A.wm);
            A.kick = 0;
            pthread_mutex_unlock(&A.wm);
            pthread_mutex_lock(&A.m);
            continue;
        }
        if (A.want_out && !A.out_on && !A.out_failed) {
            /* Opening the output is an IPC to the audio server: not under A.m. */
            A.want_out = 0;
            pthread_mutex_unlock(&A.m);
            int ok = host->pcm_open();
            pthread_mutex_lock(&A.m);
            if (ok) { A.out_on = 1; A.dev_base = -1; A.err[0] = 0; }
            else { A.out_failed = 1; snprintf(A.err, sizeof A.err, "no output"); }
        }
        uint64_t heard = 0;
        uint32_t lead = 0;
        int ok = 1;
        double ts0 = now_ms();
        if (A.out_on) {
            pthread_mutex_unlock(&A.m);
            ok = host->pcm_status(&heard, &lead);
            pthread_mutex_lock(&A.m);
        }
        double t = now_ms();
        if (t - ts0 > A.tot.ph_status) A.tot.ph_status = t - ts0;
        if (A.out_on) {
            if (!ok) { A.out_on = 0; A.out_failed = 1; snprintf(A.err, sizeof A.err, "output stopped"); }
            else {
                /* The output's frames continue the clock from where it was. */
                if (A.dev_base < 0) A.dev_base = raw_played() - (double)heard;
                A.clk_frames = A.dev_base + (double)heard;
                /* The output's lead saws by a burst (AAudio pulls 43 ms at a
                 * time on the A142): held at its peak, decaying 2 frames/ms,
                 * so the mix (and a looping ring's play cursor) moves
                 * steadily instead of jumping a burst ahead of a guest that
                 * just read the cursor (late rewrites). */
                double hold = A.clk_lead - (t - A.clk_ms) * 2;
                A.clk_lead = (double)lead > hold ? (double)lead : hold;
                A.clk_ms = t;
            }
        }
        if (A.last_cycle > 0) {
            double gap = t - A.last_cycle;
            double g2 = A.gap_env - gap * 0.001;
            A.gap_env = gap < GAP_CAP_MS ? (gap > g2 ? gap : g2) : (GAP_CAP_MS > g2 ? GAP_CAP_MS : g2);
            if (gap > A.st.gap_max) A.st.gap_max = gap;
            if (gap > A.tot.gap_max) A.tot.gap_max = gap;
            if (gap > 40) { A.tot.gaps40++; if (gap > 70) { A.tot.gaps70++; if (gap > 150) A.tot.gaps150++; } }
        }
        A.last_cycle = t;
        A.tot.pumps++;
        double raw = raw_played();
        if (raw > (double)A.written) {
            /* Starved: the next block plays now, so the mix restarts there. */
            uint64_t skip = (uint64_t)ceil(raw) - A.written;
            if (A.written && (live_count() || A.midi_live)) { A.st.underruns++; A.tot.underruns++; A.tot.skipped += skip; }
            if (A.cap && A.written) {
                int64_t z = A.cap_len - A.cap_n;
                if ((int64_t)skip < z) z = (int64_t)skip;
                if (z > 0) { memset(A.cap + A.cap_n, 0, (size_t)z * 2); A.cap_n += z; }
            }
            A.written = (uint64_t)ceil(raw);
        }
        double target = raw + lead_frames();
        while ((double)A.written < target && !A.stop && A.mem) {
            mix_block();
            if (A.out_on) {
                int16_t blk[BLOCK];
                memcpy(blk, A.pcm, sizeof blk);
                pthread_mutex_unlock(&A.m);
                int n = host->pcm_write(blk, BLOCK);
                pthread_mutex_lock(&A.m);
                A.st.writes++;
                if (n < BLOCK) { A.st.write_err++; A.tot.write_err++; }
            }
        }
        A.st.lead_sum += (double)A.written - played();
        A.st.lead_n++;
        Out o = {{0}, 0};
        pump_headers(&o);
        notify_pump(&o);
        prune();
        flush_cbs();
        double tf = now_ms();
        if (tf - t > A.tot.ph_work) A.tot.ph_work = tf - t;
        pthread_mutex_unlock(&A.m);
        fire(&o);
        pthread_mutex_lock(&A.m);
        double tw = now_ms();
        if (tw - tf > A.tot.ph_fire) A.tot.ph_fire = tw - tf;
        if (A.stop) break;
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        ts.tv_nsec += MIX_MS * 1000000L;
        if (ts.tv_nsec >= 1000000000L) { ts.tv_sec++; ts.tv_nsec -= 1000000000L; }
        /* Sleep on A.wm, not A.m: a late wakeup (the scheduler) and a wait
         * for A.m (a guest thread in an import) are told apart. */
        pthread_mutex_unlock(&A.m);
        pthread_mutex_lock(&A.wm);
        if (!A.kick) pthread_cond_timedwait(&A.cv, &A.wm, &ts);
        A.kick = 0;
        pthread_mutex_unlock(&A.wm);
        double tk = now_ms();
        pthread_mutex_lock(&A.m);
        double over = tk - tw - MIX_MS, lw = now_ms() - tk;
        if (over > A.tot.ph_sleep) A.tot.ph_sleep = over;
        if (lw > A.tot.ph_lock) A.tot.ph_lock = lw;
    }
    pthread_mutex_unlock(&A.m);
    return NULL;
}
/* A.m held. */
static void wake_mixer(void) {
    if (!A.th_on) {
        A.stop = 0;
        if (pthread_create(&A.th, NULL, mixer_main, NULL) == 0) A.th_on = 1;
    }
    pthread_mutex_lock(&A.wm);
    A.kick = 1;
    pthread_cond_signal(&A.cv);
    pthread_mutex_unlock(&A.wm);
}

/* Stop the mixer thread and the output, drop every voice. Keeps the
 * configuration (env.wine.audio.start) for the next guest. */
static void halt(void) {
    pthread_mutex_lock(&A.m);
    int had = A.th_on;
    A.stop = 1;
    pthread_mutex_unlock(&A.m);
    pthread_mutex_lock(&A.wm);
    A.kick = 1;
    pthread_cond_broadcast(&A.cv);
    pthread_mutex_unlock(&A.wm);
    if (had) pthread_join(A.th, NULL);
    pthread_mutex_lock(&A.m);
    A.th_on = 0; A.stop = 0;
    const BerrryHost *host = berrry_engine_host();
    if (A.out_on && host && host->pcm_close) host->pcm_close();
    A.out_on = 0; A.out_failed = 0; A.want_out = 0; A.started = 0;
    for (int i = 0; i < MAXV; i++) if (A.v[i].id) free_voice(&A.v[i]);
    A.nh = 0; A.wq_n = 0;
    for (int i = 0; i < A.mq_n; i++) free(A.mq[i].sx);
    A.mq_n = 0; A.midi_live = 0;
    A.written = 0; A.clk_frames = 0; A.clk_last = 0; A.clk_lead = 0;
    pthread_mutex_unlock(&A.m);
}

void wine_audio_bind(struct w2c_host *h) {
    pthread_mutex_lock(&A.m);
    A.h0 = h;
    A.mem = h ? h->mem : NULL;
    pthread_mutex_unlock(&A.m);
}
void wine_audio_unbind(void) {
    halt();
    pthread_mutex_lock(&A.m);
    A.h0 = NULL; A.mem = NULL;
    pthread_mutex_unlock(&A.m);
}

/* ---- the imports (tools/wine/gen-bind.py: while wine_audio_native) ---------- */
/* Calls per import since the last stats({calls}) read (A.m held). */
static struct { const char *name; uint32_t n; } CALLS[40];
static void count_call(const char *f) {
    for (int i = 0; i < 40; i++) {
        if (CALLS[i].name == f) { CALLS[i].n++; return; }
        if (!CALLS[i].name) { CALLS[i].name = f; CALLS[i].n = 1; return; }
    }
}
void wine_thr_where(int w);   /* wine_threads.c: the profiler's state, 1 = in here */
#define LOCKED(R, BODY) do { Out o_ = {{0}, 0}; Out *o = &o_; (void)o; wine_thr_where(1); pthread_mutex_lock(&A.m); \
    count_call(__func__); \
    if (!A.mem) { pthread_mutex_unlock(&A.m); wine_thr_where(0); return R; } BODY; pthread_mutex_unlock(&A.m); fire(o); wine_thr_where(0); } while (0)

uint32_t wine_audio_voice_open(struct w2c_host *h, uint32_t rate, uint32_t ch, uint32_t bits) {
    (void)h; uint32_t r = 0;
    LOCKED(0, r = vopen(rate, ch, bits));
    return r;
}
uint32_t wine_audio_voice_write_stream(struct w2c_host *h, uint32_t id, uint32_t ptr, uint32_t len) {
    (void)h;
    LOCKED(0, write_stream(vfind(id), ptr, len));
    return 0;
}
uint32_t wine_audio_voice_play_ring(struct w2c_host *h, uint32_t id, uint32_t ptr, uint32_t len, uint32_t off, uint32_t loop) {
    uint32_t cp = loop == 2 ? cpu01() : 0;
    LOCKED(0, { if (loop == 2) { tr('U', h ? h->tid : -2, ptr, len, cp); A.cnt.unlocks++; }
                start_out(); play_ring(vfind(id), ptr, len, off, (int)loop); });
    return 0;
}
/* Upstream (wine-assembly Dec 2026) reports an Unlock as its own import with
 * the written range; the mixer reads the ring from guest memory, so it is the
 * loop==2 refresh of voice_play_ring and the range is not needed. */
uint32_t wine_audio_voice_refresh_ring(struct w2c_host *h, uint32_t id, uint32_t ptr, uint32_t len, uint32_t off, uint32_t bytes) {
    (void)off; (void)bytes;
    return wine_audio_voice_play_ring(h, id, ptr, len, 0, 2);
}
uint32_t wine_audio_voice_stop(struct w2c_host *h, uint32_t id) {
    (void)h;
    LOCKED(0, { Voice *v = vfind(id); if (v) stop_voice(v, o); });
    return 0;
}
uint32_t wine_audio_voice_close(struct w2c_host *h, uint32_t id) {
    (void)h;
    LOCKED(0, { Voice *v = vfind(id); if (v) { free(v->nent); v->nent = NULL; v->nn = 0; v->n_set = 0; stop_voice(v, o); free_voice(v); } });
    return 0;
}
uint32_t wine_audio_voice_get_pos(struct w2c_host *h, uint32_t id) {
    uint32_t r = 0;
    LOCKED(0, { notify_pump(o); Voice *v = vfind(id); r = get_pos(v); A.cnt.get_pos++;
                if (v && v->loop) tr('P', h ? h->tid : -2, r, (uint32_t)(v->wc_at % (v->ring_len / v->fb)) * v->fb, cpu01()); });
    return r;
}
uint32_t wine_audio_voice_is_playing(struct w2c_host *h, uint32_t id) {
    (void)h; uint32_t r = 0;
    LOCKED(0, r = (uint32_t)is_playing(vfind(id), o));
    return r;
}
uint32_t wine_audio_voice_notify_set(struct w2c_host *h, uint32_t id, uint32_t ptr, uint32_t count, uint32_t size) {
    (void)h; uint32_t r = 0x80070057u;
    LOCKED(0x80070057u, r = notify_set(vfind(id), ptr, count, size, o));
    return r;
}
void wine_audio_voice_set_volume_linear(struct w2c_host *h, uint32_t id, uint32_t vol) {
    (void)h;
    LOCKED(, { Voice *v = vfind(id); if (v) { float g = vol / 65535.0f; v->gain = g > 1 ? 1 : g; } });
}
void wine_audio_voice_set_volume_db(struct w2c_host *h, uint32_t id, uint32_t cb) {
    (void)h;
    /* DirectSound attenuation: 0 = full, -10000 = silent; 10^(cB/2000). */
    LOCKED(, { Voice *v = vfind(id); int32_t c = (int32_t)cb; if (c > 0) c = 0; if (c < -10000) c = -10000;
               if (v) v->gain = (float)pow(10.0, c / 2000.0); });
}
void wine_audio_voice_set_pan(struct w2c_host *h, uint32_t id, uint32_t cb) {
    (void)h;
    LOCKED(, { Voice *v = vfind(id); int32_t c = (int32_t)cb; if (c > 10000) c = 10000; if (c < -10000) c = -10000;
               if (v) v->pan = c / 10000.0f; });
}
void wine_audio_voice_set_freq(struct w2c_host *h, uint32_t id, uint32_t hz) {
    (void)h;
    LOCKED(, { Voice *v = vfind(id); if (v) v->freq = hz ? (int)hz : v->rate; });
}
/* IDirectSound3DBuffer / Listener (id 0): stored and read back as given. */
static int32_t *spatial(uint32_t id, uint16_t **set) {
    if (!id) { *set = &A.listener_set; return A.listener; }
    Voice *v = vfind(id);
    if (!v) return NULL;
    *set = &v->sp_set;
    return v->sp;
}
void wine_audio_voice_3d_set(struct w2c_host *h, uint32_t id, uint32_t prop, uint32_t a, uint32_t b, uint32_t c) {
    (void)h;
    LOCKED(, {
        uint16_t *set; int32_t *s = spatial(id, &set);
        if (s && prop < 14) {
            s[prop] = (int32_t)a; *set |= (uint16_t)(1u << prop);
            if (prop == 0 || prop == 3 || prop == 8 || (id == 0 && (prop == 6 || prop == 9))) {
                s[prop + 1] = (int32_t)b; s[prop + 2] = (int32_t)c; *set |= (uint16_t)(3u << (prop + 1));
            } else if (id != 0 && prop == 6) { s[7] = (int32_t)b; *set |= 1u << 7; }
        }
    });
}
static uint32_t fbits(float x) { uint32_t u; memcpy(&u, &x, 4); return u; }
uint32_t wine_audio_voice_3d_get(struct w2c_host *h, uint32_t id, uint32_t prop) {
    (void)h; uint32_t r = 0;
    LOCKED(0, {
        uint16_t *set; int32_t *s = spatial(id, &set);
        if (s && prop < 16 && (*set >> prop & 1)) r = (uint32_t)s[prop];
        else if (id == 0) r = prop == 8 || prop == 10 || (prop >= 12 && prop <= 14) ? fbits(1) : 0;
        else if (prop == 6 || prop == 7) r = 360;
        else if (prop == 10 || prop == 12) r = fbits(1);
        else if (prop == 13) r = fbits(1e9f);
    });
    return r;
}

uint32_t wine_audio_wave_out_open(struct w2c_host *h, uint32_t rate, uint32_t ch, uint32_t bits, uint32_t type, uint32_t cb, uint32_t inst) {
    (void)h; uint32_t id = 0;
    LOCKED(0, {
        id = vopen(rate, ch, bits);
        Voice *v = vfind(id);
        if (v) { v->mode = M_STREAM; v->wave = 1; v->reg_type = (int)type; v->reg_cb = cb; v->reg_inst = inst; }
        A.cnt.wave_opens++; A.cnt.last_wave_out = id;
    });
    return id;
}
uint32_t wine_audio_wave_out_write(struct w2c_host *h, uint32_t handle, uint32_t ptr, uint32_t len) {
    (void)h;
    LOCKED(0, { A.cnt.wave_writes++; A.cnt.wave_bytes += len; write_stream(vfind(handle), ptr, len); });
    return 0;
}
uint32_t wine_audio_wave_out_schedule_done(struct w2c_host *h, uint32_t handle, uint32_t wa, uint32_t ga, uint32_t len) {
    (void)h; (void)len;
    if (!wa) return 0;
    LOCKED(0, {
        Voice *v = vfind(handle);
        Hdr *x = NULL;
        for (int i = 0; i < A.nh; i++) if (A.hd[i].used && A.hd[i].handle == handle && A.hd[i].wa == wa) { x = &A.hd[i]; break; }
        if (!x && A.nh < MAXH) x = &A.hd[A.nh++];
        if (x) {
            x->used = 1; x->handle = handle; x->wa = wa; x->ga = ga;
            x->due = v ? v->bytes_written : 0;
            x->type = v && v->wave ? v->reg_type : 0; x->cb = v ? v->reg_cb : 0; x->inst = v ? v->reg_inst : 0;
            if (!v) { complete_hdr(x, o); compact_hdrs(); }
        }
        flush_cbs();
    });
    return 0;
}
uint32_t wine_audio_wave_out_reset(struct w2c_host *h, uint32_t handle) {
    (void)h; uint32_t r = 5;
    LOCKED(5, {
        Voice *v = vfind(handle);
        if (v && v->wave) {
            for (int i = 0; i < A.nh; i++) if (A.hd[i].used && A.hd[i].handle == handle) complete_hdr(&A.hd[i], o);
            compact_hdrs();
            stop_voice(v, o);
            flush_cbs();
            r = 0;
        }
    });
    return r;
}
uint32_t wine_audio_wave_out_pause(struct w2c_host *h, uint32_t handle) {
    (void)h; uint32_t r = 5;
    LOCKED(5, {
        Voice *v = vfind(handle);
        if (v && v->mode == M_STREAM) {
            if (!v->paused) { v->paused_pos = get_pos(v); v->paused = 1; }
            r = 0;
        }
    });
    return r;
}
uint32_t wine_audio_wave_out_restart(struct w2c_host *h, uint32_t handle) {
    (void)h; uint32_t r = 5;
    LOCKED(5, {
        Voice *v = vfind(handle);
        if (v && v->mode == M_STREAM) {
            if (v->paused) {
                /* Resume from what was heard: the mixed-ahead tail plays again. */
                v->paused = 0;
                double p = (double)(v->paused_pos / (uint32_t)v->fb);
                v->pos = p > (double)v->base ? p : (double)v->base;
                v->an_n = 0; v->live = 1;
            }
            r = 0;
        }
    });
    return r;
}
uint32_t wine_audio_wave_out_close(struct w2c_host *h, uint32_t handle) {
    (void)h; uint32_t r = 5;
    LOCKED(5, {
        Voice *v = vfind(handle);
        if (v && v->wave) {
            for (int i = 0; i < A.nh; i++) if (A.hd[i].handle == handle) A.hd[i].used = 0;
            compact_hdrs();
            stop_voice(v, o);
            free_voice(v);
            r = 0;
        }
    });
    return r;
}
uint32_t wine_audio_wave_out_get_pos(struct w2c_host *h, uint32_t handle) {
    (void)h; uint32_t r = 0;
    LOCKED(0, r = get_pos(vfind(handle)));
    return r;
}
void wine_audio_wave_out_set_volume(struct w2c_host *h, uint32_t handle, uint32_t vol) {
    (void)h;
    LOCKED(, { Voice *v = vfind(handle); if (v) { float g = vol / 65535.0f; v->gain = g > 1 ? 1 : g; } });
}

/* ---- env.wine.audio ------------------------------------------------------------ */
static double num_prop(JSContext *c, JSValueConst o, const char *k, double d) {
    if (!JS_IsObject(o)) return d;
    JSValue v = JS_GetPropertyStr(c, o, k);
    double r = d;
    if (!JS_IsUndefined(v) && !JS_IsNull(v)) JS_ToFloat64(c, &r, v);
    JS_FreeValue(c, v);
    return r;
}
/* start({capture: seconds, lead: margin ms, cursor: 'heard'}) -> true. */
static JSValue js_start(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t;
    JSValueConst o = argc > 0 ? v[0] : JS_UNDEFINED;
    double cap = num_prop(c, o, "capture", 0), lead = num_prop(c, o, "lead", 0);
    int heard = 0;
    if (JS_IsObject(o)) {
        JSValue cu = JS_GetPropertyStr(c, o, "cursor");
        const char *s = JS_IsString(cu) ? JS_ToCString(c, cu) : NULL;
        heard = s && !strcmp(s, "heard");
        if (s) JS_FreeCString(c, s);
        JS_FreeValue(c, cu);
    }
    halt();
    pthread_mutex_lock(&A.m);
    A.on = 1; A.margin_ms = lead > 0 ? (int)lead : 0; A.cursor_heard = heard;
    A.ahead_on = num_prop(c, o, "ahead", 1) != 0;
    A.gp_lerp = num_prop(c, o, "gplerp", 1) != 0;
    free(A.cap); A.cap = NULL; A.cap_len = A.cap_n = 0;
    if (cap > 0) {
        A.cap_len = (int64_t)(cap * OUT_RATE);
        A.cap = calloc((size_t)A.cap_len, 2);
        if (!A.cap) A.cap_len = 0;
    }
    memset(&A.st, 0, sizeof A.st); memset(&A.tot, 0, sizeof A.tot); memset(&A.cnt, 0, sizeof A.cnt);
    A.starved_total = 0; A.midi_energy = 0; A.midi_audible = A.midi_rendered = A.midi_events = 0;
    A.listener_set = 0;
    atomic_store(&wine_audio_native, 1);
    pthread_mutex_unlock(&A.m);
    return JS_TRUE;
}
static JSValue js_stop(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)c; (void)t; (void)argc; (void)v;
    atomic_store(&wine_audio_native, 0);
    halt();
    pthread_mutex_lock(&A.m);
    A.on = 0;
    pthread_mutex_unlock(&A.m);
    return JS_UNDEFINED;
}
static JSValue js_start_out(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)c; (void)t; (void)argc; (void)v;
    pthread_mutex_lock(&A.m);
    start_out();
    pthread_mutex_unlock(&A.m);
    return JS_UNDEFINED;
}
#define SETN(o, k, x) JS_SetPropertyStr(c, o, k, JS_NewFloat64(c, (double)(x)))
static JSValue js_stats(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t; (void)argc; (void)v;
    JSValue o = JS_NewObject(c), tot = JS_NewObject(c), cnt = JS_NewObject(c);
    pthread_mutex_lock(&A.m);
    int nv = 0;
    for (int i = 0; i < MAXV; i++) if (A.v[i].id) nv++;
    double lead = A.st.lead_n ? A.st.lead_sum / A.st.lead_n / OUT_RATE * 1000 : 0;
    SETN(o, "voices", nv); SETN(o, "live", live_count());
    JS_SetPropertyStr(c, o, "out", JS_NewString(c, A.out_on ? "pcm" : A.started ? "clock" : "off"));
    JS_SetPropertyStr(c, o, "error", JS_NewString(c, A.err));
    JS_SetPropertyStr(c, o, "mixer", JS_NewString(c, "native"));
    SETN(o, "played", floor(played())); SETN(o, "written", A.written); SETN(o, "frames", floor(A.clk_frames));
    SETN(o, "leadMs", round(lead * 10) / 10);
    /* What a sound started now waits before it is heard: the output's lead
     * plus the margin, in ms. */
    SETN(o, "latencyMs", round(lead_frames() / OUT_RATE * 10000) / 10);
    SETN(o, "outLeadMs", round(A.clk_lead / OUT_RATE * 10000) / 10);
    SETN(o, "underruns", A.st.underruns); SETN(o, "starved", A.st.starved); SETN(o, "blocks", A.st.blocks);
    SETN(o, "mixMsPerBlock", A.st.blocks ? round(A.st.mix_ms / A.st.blocks * 1000) / 1000 : 0);
    SETN(o, "mixMaxMs", round(A.st.mix_max * 10) / 10);
    SETN(o, "writes", A.st.writes); SETN(o, "writeErrors", A.st.write_err);
    SETN(o, "late", A.st.late); SETN(o, "lateBytes", A.st.late_bytes);
    SETN(o, "gapMaxMs", round(A.st.gap_max)); SETN(o, "stale", A.st.stale);
    SETN(tot, "underruns", A.tot.underruns); SETN(tot, "skipped", A.tot.skipped); SETN(tot, "starved", A.tot.starved);
    SETN(tot, "late", A.tot.late); SETN(tot, "lateBytes", A.tot.late_bytes); SETN(tot, "writeErr", A.tot.write_err);
    SETN(tot, "gapMax", round(A.tot.gap_max)); SETN(tot, "pumps", A.tot.pumps); SETN(tot, "stale", A.tot.stale);
    SETN(tot, "ringBlocks", A.tot.ring_blocks); SETN(tot, "gaps40", A.tot.gaps40); SETN(tot, "gaps70", A.tot.gaps70);
    SETN(tot, "gaps150", A.tot.gaps150);
    SETN(tot, "phSleep", round(A.tot.ph_sleep)); SETN(tot, "phLock", round(A.tot.ph_lock)); SETN(tot, "phStatus", round(A.tot.ph_status));
    SETN(tot, "phWork", round(A.tot.ph_work)); SETN(tot, "phFire", round(A.tot.ph_fire));
    SETN(tot, "lateLagMs", round(A.tot.late_lag)); SETN(tot, "lateAgeMs", round(A.tot.late_age));
    SETN(tot, "aheadMs", round(A.tot.ahead_ms));
    SETN(cnt, "waveOpens", A.cnt.wave_opens); SETN(cnt, "waveWrites", A.cnt.wave_writes); SETN(cnt, "waveBytes", A.cnt.wave_bytes);
    SETN(cnt, "womDone", A.cnt.wom_done); SETN(cnt, "plays", A.cnt.plays); SETN(cnt, "notifies", A.cnt.notifies);
    SETN(cnt, "lastWaveOut", A.cnt.last_wave_out);
    SETN(cnt, "getPos", A.cnt.get_pos); SETN(cnt, "unlocks", A.cnt.unlocks);
    SETN(o, "starvedTotal", A.starved_total);
    SETN(o, "midiEnergy", A.midi_energy); SETN(o, "midiAudible", A.midi_audible); SETN(o, "midiRendered", A.midi_rendered);
    SETN(o, "midiEvents", A.midi_events); SETN(o, "midiQueued", A.mq_n); SETN(o, "midiLive", A.midi_live);
    JS_SetPropertyStr(c, o, "active", JS_NewBool(c, A.started));
    JS_SetPropertyStr(c, o, "playing", JS_NewBool(c, live_count() > 0 || A.midi_live || A.mq_n));
    pthread_mutex_unlock(&A.m);
    JS_SetPropertyStr(c, o, "totals", tot);
    JS_SetPropertyStr(c, o, "counts", cnt);
    return o;
}
/* resetStats(): the per-window stats; resetStats('gap'): the totals' worst
 * gap and phase times (a test's 10 s window). */
static JSValue js_reset_stats(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t;
    const char *w = argc > 0 && JS_IsString(v[0]) ? JS_ToCString(c, v[0]) : NULL;
    pthread_mutex_lock(&A.m);
    if (w && !strcmp(w, "gap")) {
        A.tot.gap_max = 0; A.tot.ph_sleep = A.tot.ph_lock = A.tot.ph_status = A.tot.ph_work = A.tot.ph_fire = 0;
        A.tot.late_lag = A.tot.late_age = 0;
    } else memset(&A.st, 0, sizeof A.st);
    pthread_mutex_unlock(&A.m);
    if (w) JS_FreeCString(c, w);
    return JS_UNDEFINED;
}
/* The mixed PCM so far (capture seconds given to start), as an Int16Array. */
static JSValue js_capture(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t; (void)argc; (void)v;
    pthread_mutex_lock(&A.m);
    if (!A.cap) { pthread_mutex_unlock(&A.m); return JS_NULL; }
    JSValue buf = JS_NewArrayBufferCopy(c, (const uint8_t *)A.cap, (size_t)A.cap_n * 2);
    int64_t n = A.cap_n;
    pthread_mutex_unlock(&A.m);
    if (JS_IsException(buf)) return buf;
    JSValue args[3] = {buf, JS_NewInt32(c, 0), JS_NewFloat64(c, (double)n)};
    JSValue a = JS_NewTypedArray(c, 3, args, JS_TYPED_ARRAY_INT16);
    JS_FreeValue(c, buf);
    return a;
}
static JSValue js_voice_info(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t; (void)argc; (void)v;
    JSValue a = JS_NewArray(c);
    uint32_t n = 0;
    pthread_mutex_lock(&A.m);
    for (int i = 0; i < MAXV; i++) {
        Voice *x = &A.v[i];
        if (!x->id || !x->live) continue;
        JSValue o = JS_NewObject(c);
        SETN(o, "id", x->id);
        JS_SetPropertyStr(c, o, "mode", JS_NewString(c, x->mode == M_STREAM ? "stream" : x->mode == M_SNAP ? "snapshot" : "none"));
        JS_SetPropertyStr(c, o, "loop", JS_NewBool(c, x->loop));
        SETN(o, "rate", x->rate); SETN(o, "freq", x->freq); SETN(o, "ch", x->ch); SETN(o, "bits", x->bits);
        SETN(o, "ring", x->ring_len ? x->ring_len : x->size);
        JS_SetPropertyUint32(c, a, n++, o);
    }
    pthread_mutex_unlock(&A.m);
    return a;
}
static JSValue js_get_pos(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t;
    uint32_t id = 0, r = 0;
    if (argc > 0) JS_ToUint32(c, &id, v[0]);
    pthread_mutex_lock(&A.m);
    if (A.mem) r = get_pos(vfind(id));
    pthread_mutex_unlock(&A.m);
    return JS_NewUint32(c, r);
}
/* {played, written, now, lead}: lib/_wine_midi.js's clock in native mode.
 * now = the first frame not mixed yet, where a message sent now plays. */
static JSValue js_clock(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t; (void)argc; (void)v;
    JSValue o = JS_NewObject(c);
    pthread_mutex_lock(&A.m);
    double p = A.started ? played() : 0, w = (double)A.written, n = A.started ? raw_played() + lead_frames() : 0;
    pthread_mutex_unlock(&A.m);
    SETN(o, "played", p); SETN(o, "written", w); SETN(o, "now", n > w ? n : w);
    return o;
}
/* midi(synth, frame, msg): a channel message (status | d1 << 8 | d2 << 16)
 * for output frame `frame`; midiSysex(synth, frame, bytes). */
static JSValue js_midi(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t;
    int32_t s = 0; double f = 0; uint32_t m = 0;
    if (argc < 3 || JS_ToInt32(c, &s, v[0]) || JS_ToFloat64(c, &f, v[1]) || JS_ToUint32(c, &m, v[2])) return JS_UNDEFINED;
    pthread_mutex_lock(&A.m);
    mq_add(f, s, m, NULL, 0);
    pthread_mutex_unlock(&A.m);
    return JS_UNDEFINED;
}
static JSValue js_midi_sysex(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t;
    int32_t s = 0; double f = 0;
    if (argc < 3 || JS_ToInt32(c, &s, v[0]) || JS_ToFloat64(c, &f, v[1])) return JS_UNDEFINED;
    size_t off = 0, len = 0, el = 0, size = 0;
    JSValue buf = JS_GetTypedArrayBuffer(c, v[2], &off, &len, &el);
    if (JS_IsException(buf)) return buf;
    uint8_t *b = JS_GetArrayBuffer(c, &size, buf);
    if (b && el == 1 && off <= size && len <= size - off && len) {
        pthread_mutex_lock(&A.m);
        mq_add(f, s, 0, b + off, len);
        pthread_mutex_unlock(&A.m);
    }
    JS_FreeValue(c, buf);
    return JS_UNDEFINED;
}
/* midiFlush(synth, from, noteOns): drop the synth's queued events (all, or
 * with noteOns only its note-ons at or after `from`): a reset or stop. */
static JSValue js_midi_flush(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t;
    int32_t s = 0, ons = 0; double f = 0;
    if (argc < 1 || JS_ToInt32(c, &s, v[0])) return JS_UNDEFINED;
    if (argc > 1) JS_ToFloat64(c, &f, v[1]);
    if (argc > 2) ons = JS_ToBool(c, v[2]);
    pthread_mutex_lock(&A.m);
    for (int i = A.mq_n - 1; i >= 0; i--) {
        MEv *e = &A.mq[i];
        if (e->synth != s) continue;
        if (ons && (e->sx || (e->st & 0xF0) != 0x90 || e->f < f)) continue;
        mq_remove(i);
    }
    pthread_mutex_unlock(&A.m);
    return JS_UNDEFINED;
}
/* calls() -> "voice_get_pos 1000, ..." since the last calls(), and resets. */
static JSValue js_calls(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t; (void)argc; (void)v;
    char buf[1024];
    size_t len = 0;
    buf[0] = 0;
    pthread_mutex_lock(&A.m);
    for (int i = 0; i < 40 && CALLS[i].name; i++) {
        if (CALLS[i].n && len < sizeof buf - 64)
            len += (size_t)snprintf(buf + len, sizeof buf - len, "%s%s %u", len ? ", " : "",
                                    CALLS[i].name + (strncmp(CALLS[i].name, "wine_audio_", 11) ? 0 : 11), CALLS[i].n);
        CALLS[i].n = 0;
    }
    pthread_mutex_unlock(&A.m);
    return JS_NewString(c, buf);
}
static JSValue js_trace(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t; (void)argc; (void)v;
    char *buf = malloc(TRN * 64 + 1);
    size_t len = 0;
    pthread_mutex_lock(&A.m);
    unsigned n = tr_n < TRN ? tr_n : TRN;
    double t0 = n ? TR[(tr_n - n) % TRN].t : 0;
    for (unsigned k = 0; k < n; k++) {
        unsigned i = (tr_n - n + k) % TRN;
        len += (size_t)snprintf(buf + len, 64, "%.1f %c%d %u %u %u\n", TR[i].t - t0, TR[i].op, TR[i].tid, TR[i].a, TR[i].b, TR[i].c);
    }
    pthread_mutex_unlock(&A.m);
    buf[len] = 0;
    JSValue r = JS_NewString(c, buf);
    free(buf);
    return r;
}
/* env.wine.runGC() -> ms a full QuickJS collection took (jsprof). */
static JSValue js_run_gc(JSContext *c, JSValueConst t, int argc, JSValueConst *v) {
    (void)t; (void)argc; (void)v;
    double t0 = now_ms();
    JS_RunGC(JS_GetRuntime(c));
    return JS_NewFloat64(c, now_ms() - t0);
}

void wine_audio_install(JSContext *c, JSValue wine) {
    JSValue a = JS_NewObject(c);
    struct { const char *n; JSCFunction *f; int len; } fns[] = {
        {"start", js_start, 1}, {"stop", js_stop, 0}, {"startOut", js_start_out, 0},
        {"stats", js_stats, 0}, {"resetStats", js_reset_stats, 0}, {"capture", js_capture, 0},
        {"voiceInfo", js_voice_info, 0}, {"getPos", js_get_pos, 1}, {"clock", js_clock, 0},
        {"trace", js_trace, 0}, {"calls", js_calls, 0}, {"midi", js_midi, 3}, {"midiSysex", js_midi_sysex, 3}, {"midiFlush", js_midi_flush, 3},
    };
    for (size_t i = 0; i < sizeof fns / sizeof fns[0]; i++)
        JS_SetPropertyStr(c, a, fns[i].n, JS_NewCFunction(c, fns[i].f, fns[i].n, fns[i].len));
    const BerrryHost *host = berrry_engine_host();
    JS_SetPropertyStr(c, a, "output", JS_NewBool(c, host && host->pcm_open && host->pcm_write && host->pcm_status));
    JS_SetPropertyStr(c, wine, "audio", a);
    JS_SetPropertyStr(c, wine, "runGC", JS_NewCFunction(c, js_run_gc, "runGC", 0));
}
