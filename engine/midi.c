/* engine/midi.c -- env.midi: a General MIDI software synth on every host.
 *
 * TinySoundFont (engine/vendor/tinysoundfont/, NOTICE.md) plays a SoundFont 2
 * bank; TinyMidiLoader flattens a Standard MIDI File into timed messages. The
 * JS mixer (lib/_wine_audio.js for berrry-wine's midiOut/midiStream/MCI) owns
 * the clock: it sends short messages when they are due and calls render()
 * once per 882-frame block, so this file is pure mechanism -- no thread, no
 * device, no timing.
 *
 *   load(absPath) -> id      a synth on an .sf2 (0 + error() on failure)
 *   send(id, status, d1, d2) one channel message, applied now
 *   sysex(id, bytes) -> 1|0  GM/GS/XG reset, GM master volume; rest ignored
 *   reset(id)                all sound off + controllers reset
 *   render(id, out, offset, frames) -> active voices
 *                            ADDS 44100 Hz mono floats into a Float32Array
 *   voices(out, voices, startFrame, gain) -> voices still sounding
 *                            a wavetable voice mixer (no SoundFont, no id):
 *                            ADDS into an Int16Array, see js_midi_voices
 *   gain(id, g)              output multiplier, 1.0 = BASE_LEVEL below
 *   close(id)
 *   parseFile(bytes) -> {ms: Float64Array, msg: Uint32Array, lengthMs}
 *                            SMF (format 0/1) or RIFF RMID; channel messages
 *                            only, status | d1 << 8 | d2 << 16, tempo applied
 *
 * A loaded bank is cached per path for the process (decoded samples are the
 * big part, ~2x the .sf2); each synth is a tsf_copy sharing it, so a JS
 * reload that never called close() leaks voices and channels, not samples.
 * One lock guards the table and the synths: JS normally calls from one
 * thread, but nothing here assumes which. Output gain is applied at mix time
 * (tsf bakes its own gain into a voice at note-on), so gain() and master
 * volume take effect mid-note. Vendored commit:
 * schellingb/TinySoundFont 853a0a171759f1ddba0de1442133a75912bbeffa. */
#include "engine.h"
#include "midi.h"

#if defined(__clang__) || defined(__GNUC__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wall"
#pragma GCC diagnostic ignored "-Wextra"
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wsign-compare"
#endif
#define TSF_IMPLEMENTATION
#include "vendor/tinysoundfont/tsf.h"
#define TML_IMPLEMENTATION
#include "vendor/tinysoundfont/tml.h"
#if defined(__clang__) || defined(__GNUC__)
#pragma GCC diagnostic pop
#endif

#define MIDI_RATE 44100
#define MIDI_MAX_SYNTHS 16
#define MIDI_MAX_BANKS 4
/* Voices per synth: pre-allocated, so render cost is bounded and note-on
 * never allocates; past it a note steals the voice furthest into release. */
#define MIDI_MAX_VOICES 64
#define MIDI_SCRATCH 1024
/* gain 1.0: a dense GM arrangement (7 parts + kit, CC7 100, velocity 96)
 * lands near -18 dBFS RMS with peaks near -6 dBFS: just under a typical
 * game's 8/16-bit sound effects, with headroom before the JS mixer's hard
 * clip. scripts/test-midi.sh prints the measured level. */
#define BASE_LEVEL 0.35f

typedef struct {
    char *path;
    tsf *base;              /* never rendered: the samples the copies share */
} MidiBank;

typedef struct {
    tsf *f;                 /* NULL = free slot */
    float gain, master;
    float scratch[MIDI_SCRATCH];
} MidiSynth;

static pthread_mutex_t g_midi_lock = PTHREAD_MUTEX_INITIALIZER;
static MidiBank g_banks[MIDI_MAX_BANKS];
static MidiSynth *g_synths[MIDI_MAX_SYNTHS];
static char g_midi_error[256];

static void midi_set_error(const char *fmt, const char *arg) {
    snprintf(g_midi_error, sizeof g_midi_error, fmt, arg ? arg : "");
}

/* GM power-on state: program 0 everywhere, the drum kit on channel 10,
 * CC7 100 (GM's default, tsf starts at 127), centred, bend range 2. */
static void midi_channels_init(tsf *f) {
    for (int ch = 0; ch < 16; ch++) {
        tsf_channel_set_presetnumber(f, ch, 0, ch == 9);
        tsf_channel_midi_control(f, ch, 121, 0);
        tsf_channel_midi_control(f, ch, 7, 100);
        tsf_channel_set_pitchwheel(f, ch, 8192);
        tsf_channel_set_sustain(f, ch, 0);
    }
    /* CC121 clears the bank, which the drum lookup above already used. */
}

static MidiSynth *midi_get(JSContext *ctx, JSValueConst v) {
    int32_t id = 0;
    if (JS_ToInt32(ctx, &id, v) || id < 1 || id > MIDI_MAX_SYNTHS) return NULL;
    MidiSynth *s = g_synths[id - 1];
    return s && s->f ? s : NULL;
}

static JSValue js_midi_load(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    const char *arg = argc > 0 ? JS_ToCString(ctx, argv[0]) : NULL;
    if (!arg) { midi_set_error("load: no path%s", ""); return JS_NewInt32(ctx, 0); }
    /* The same path rules as env.fs: VIBE_DATA/... and relative paths land in
     * this host's data directory (iOS Documents, the Kindle's, --data-root). */
    char *resolved = resolve_env_fs_path(runner(ctx), arg, 1);
    const char *path = resolved ? resolved : arg;
    int id = 0;
    pthread_mutex_lock(&g_midi_lock);
    tsf *base = NULL;
    int bi = -1;
    for (int i = 0; i < MIDI_MAX_BANKS; i++)
        if (g_banks[i].path && !strcmp(g_banks[i].path, path)) { base = g_banks[i].base; break; }
    if (!base) {
        for (int i = 0; i < MIDI_MAX_BANKS && bi < 0; i++) if (!g_banks[i].path) bi = i;
        if (bi < 0) {
            /* Full: drop the first bank no synth shares (refCount 1 = base only). */
            for (int i = 0; i < MIDI_MAX_BANKS && bi < 0; i++)
                if (!g_banks[i].base->refCount || *g_banks[i].base->refCount <= 1) {
                    tsf_close(g_banks[i].base);
                    free(g_banks[i].path);
                    g_banks[i].path = NULL; g_banks[i].base = NULL;
                    bi = i;
                }
        }
        if (bi < 0) { midi_set_error("load: too many soundfonts in use%s", ""); goto out; }
        base = tsf_load_filename(path);
        if (!base) { midi_set_error("load: cannot read soundfont %s", path); goto out; }
        g_banks[bi].path = strdup(path);
        g_banks[bi].base = base;
    }
    int slot = -1;
    for (int i = 0; i < MIDI_MAX_SYNTHS && slot < 0; i++) if (!g_synths[i] || !g_synths[i]->f) slot = i;
    if (slot < 0) { midi_set_error("load: too many synths open (%s)", "close some"); goto out; }
    if (!g_synths[slot]) g_synths[slot] = calloc(1, sizeof(MidiSynth));
    MidiSynth *s = g_synths[slot];
    tsf *f = s ? tsf_copy(base) : NULL;
    if (!f || !tsf_set_max_voices(f, MIDI_MAX_VOICES)) {
        if (f) tsf_close(f);
        midi_set_error("load: out of memory%s", "");
        goto out;
    }
    tsf_set_output(f, TSF_MONO, MIDI_RATE, 0.0f);
    midi_channels_init(f);
    s->f = f;
    s->gain = 1.0f;
    s->master = 1.0f;
    g_midi_error[0] = 0;
    id = slot + 1;
out:
    pthread_mutex_unlock(&g_midi_lock);
    free(resolved);
    JS_FreeCString(ctx, arg);
    return JS_NewInt32(ctx, id);
}

static JSValue js_midi_error(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    pthread_mutex_lock(&g_midi_lock);
    JSValue v = JS_NewString(ctx, g_midi_error);
    pthread_mutex_unlock(&g_midi_lock);
    return v;
}

static void midi_send(tsf *f, int status, int d1, int d2) {
    int ch = status & 0x0F;
    d1 &= 0x7F; d2 &= 0x7F;
    switch (status & 0xF0) {
    case 0x80: tsf_channel_note_off(f, ch, d1); break;
    case 0x90:
        if (d2) tsf_channel_note_on(f, ch, d1, d2 / 127.0f);
        else tsf_channel_note_off(f, ch, d1);
        break;
    case 0xB0:
        tsf_channel_midi_control(f, ch, d1, d2);
        /* GM "reset all controllers" also centres the bend and lifts sustain. */
        if (d1 == 121) { tsf_channel_set_pitchwheel(f, ch, 8192); tsf_channel_set_sustain(f, ch, 0); }
        break;
    case 0xC0: tsf_channel_set_presetnumber(f, ch, d1, ch == 9); break;
    case 0xE0: tsf_channel_set_pitchwheel(f, ch, d1 | (d2 << 7)); break;
    default: break;  /* 0xA0 poly / 0xD0 channel pressure: tsf has no modulators */
    }
}

static MidiSynth *midi_by_id(int id) {
    if (id < 1 || id > MIDI_MAX_SYNTHS) return NULL;
    MidiSynth *s = g_synths[id - 1];
    return s && s->f ? s : NULL;
}

void berrry_midi_send(int id, int status, int d1, int d2) {
    pthread_mutex_lock(&g_midi_lock);
    MidiSynth *s = midi_by_id(id);
    if (s && status >= 0x80 && status <= 0xEF) midi_send(s->f, status, d1, d2);
    pthread_mutex_unlock(&g_midi_lock);
}

static int midi_sysex_locked(MidiSynth *s, const uint8_t *p, size_t n) {
    if (!s) return 0;
    if (n && p[0] == 0xF0) { p++; n--; }
    int gm_on = n >= 4 && p[0] == 0x7E && p[2] == 0x09 && (p[3] == 0x01 || p[3] == 0x03);
    int gs = n >= 9 && p[0] == 0x41 && p[2] == 0x42 && p[3] == 0x12 &&
             p[4] == 0x40 && p[5] == 0x00 && p[6] == 0x7F && p[7] == 0x00;
    int xg = n >= 7 && p[0] == 0x43 && (p[1] & 0xF0) == 0x10 && p[2] == 0x4C &&
             p[3] == 0x00 && p[4] == 0x00 && p[5] == 0x7E && p[6] == 0x00;
    if (gm_on || gs || xg) {
        tsf_reset(s->f);
        midi_channels_init(s->f);
        s->master = 1.0f;
        return 1;
    }
    if (n >= 6 && p[0] == 0x7F && p[2] == 0x04 && p[3] == 0x01) {
        /* GM master volume, 14-bit, applied as a linear factor. */
        s->master = (float)((p[4] & 0x7F) | ((p[5] & 0x7F) << 7)) / 16383.0f;
        return 1;
    }
    return 0;
}

int berrry_midi_sysex(int id, const uint8_t *p, size_t n) {
    pthread_mutex_lock(&g_midi_lock);
    int done = midi_sysex_locked(midi_by_id(id), p, n);
    pthread_mutex_unlock(&g_midi_lock);
    return done;
}

static int midi_render_locked(MidiSynth *s, float *out, int frames) {
    int active = 0;
    if (s && (active = tsf_active_voice_count(s->f)) > 0) {
        float g = BASE_LEVEL * s->gain * s->master;
        for (int done = 0; done < frames; ) {
            int n = frames - done < MIDI_SCRATCH ? frames - done : MIDI_SCRATCH;
            tsf_render_float(s->f, s->scratch, n, 0);
            for (int i = 0; i < n; i++) out[done + i] += g * s->scratch[i];
            done += n;
        }
        active = tsf_active_voice_count(s->f);
    }
    return active;
}

int berrry_midi_render(int id, float *out, int frames) {
    if (frames <= 0) return 0;
    pthread_mutex_lock(&g_midi_lock);
    int active = midi_render_locked(midi_by_id(id), out, frames);
    pthread_mutex_unlock(&g_midi_lock);
    return active;
}

static JSValue js_midi_send(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    int32_t st = 0, d1 = 0, d2 = 0;
    if (argc < 2 || JS_ToInt32(ctx, &st, argv[1])) return JS_UNDEFINED;
    if (argc > 2) JS_ToInt32(ctx, &d1, argv[2]);
    if (argc > 3) JS_ToInt32(ctx, &d2, argv[3]);
    pthread_mutex_lock(&g_midi_lock);
    MidiSynth *s = midi_get(ctx, argv[0]);
    if (s && st >= 0x80 && st <= 0xEF) midi_send(s->f, st, d1, d2);
    pthread_mutex_unlock(&g_midi_lock);
    return JS_UNDEFINED;
}

static int typed_bytes(JSContext *ctx, JSValueConst v, uint8_t **bytes, size_t *len, size_t *bpe) {
    size_t offset = 0, byte_len = 0, size = 0;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, v, &offset, &byte_len, bpe);
    if (JS_IsException(buf)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return 0;
    }
    uint8_t *base = JS_GetArrayBuffer(ctx, &size, buf);
    JS_FreeValue(ctx, buf);
    if (!base || offset > size || byte_len > size - offset) return 0;
    *bytes = base + offset;
    *len = byte_len;
    return 1;
}

static JSValue js_midi_sysex(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    uint8_t *p = NULL;
    size_t n = 0, bpe = 0;
    if (argc < 2 || !typed_bytes(ctx, argv[1], &p, &n, &bpe) || bpe != 1) return JS_NewInt32(ctx, 0);
    /* Leading F0 optional; trailing F7 optional. */
    pthread_mutex_lock(&g_midi_lock);
    int done = midi_sysex_locked(midi_get(ctx, argv[0]), p, n);
    pthread_mutex_unlock(&g_midi_lock);
    return JS_NewInt32(ctx, done);
}

static JSValue js_midi_reset(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    pthread_mutex_lock(&g_midi_lock);
    MidiSynth *s = midi_get(ctx, argv[0]);
    if (s) {
        /* midiOutReset: silence now and reset controllers; programs stay. */
        for (int ch = 0; ch < 16; ch++) {
            tsf_channel_sounds_off_all(s->f, ch);
            midi_send(s->f, 0xB0 | ch, 121, 0);
            tsf_channel_midi_control(s->f, ch, 7, 100);
        }
    }
    pthread_mutex_unlock(&g_midi_lock);
    return JS_UNDEFINED;
}

static JSValue js_midi_render(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    uint8_t *bytes = NULL;
    size_t len = 0, bpe = 0;
    int32_t offset = 0, frames = 0;
    if (argc < 4 || !typed_bytes(ctx, argv[1], &bytes, &len, &bpe) || bpe != 4 ||
        JS_ToInt32(ctx, &offset, argv[2]) || JS_ToInt32(ctx, &frames, argv[3]))
        return JS_NewInt32(ctx, 0);
    size_t count = len / 4;
    if (offset < 0 || frames <= 0 || (size_t)offset >= count) return JS_NewInt32(ctx, 0);
    if ((size_t)frames > count - (size_t)offset) frames = (int32_t)(count - (size_t)offset);
    float *out = (float *)bytes + offset;
    pthread_mutex_lock(&g_midi_lock);
    int active = midi_render_locked(midi_get(ctx, argv[0]), out, frames);
    pthread_mutex_unlock(&g_midi_lock);
    return JS_NewInt32(ctx, active);
}

/* voices(out, voices, startFrame, gain) -> voices still sounding after it.
 * The inner loop of a JS wavetable synth (app.chords), in fixed point: each
 * voice {start, end, phase, step, env, envMul, attack, table, amp} plays
 * table (an Int16Array of N+1 samples, t[N] == t[0]) from phase, stepping
 * `step` samples a frame with linear interpolation, times env (multiplied
 * by envMul every frame), amp, gain and a linear ramp over the first
 * `attack` frames. Frames start..end-1 that fall in startFrame +
 * [0, out.length) are summed, then added into out (an Int16Array) with
 * saturation; phase and env are written back so the next call continues.
 * Integer only (Q16 phase, Q30 envelope): on an emulated x87 (bare metal
 * under QEMU) a voice-frame costs about what an integer add does, against
 * 6.8 us for the same loop in JS. No synth id, no lock: pure compute. */
static double obj_num(JSContext *ctx, JSValueConst o, const char *k, double dflt) {
    JSValue v = JS_GetPropertyStr(ctx, o, k);
    double d = dflt;
    if (!JS_IsUndefined(v) && JS_ToFloat64(ctx, &d, v)) d = dflt;
    JS_FreeValue(ctx, v);
    return d == d ? d : dflt;
}

static JSValue js_midi_voices(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    uint8_t *ob = NULL;
    size_t olen = 0, bpe = 0;
    double start_d = 0, gain = 1;
    if (argc < 3 || !typed_bytes(ctx, argv[0], &ob, &olen, &bpe) || bpe != 2 ||
        JS_ToFloat64(ctx, &start_d, argv[2]) || !JS_IsObject(argv[1]))
        return JS_NewInt32(ctx, -1);
    int64_t nv = (int64_t)obj_num(ctx, argv[1], "length", 0);
    if (argc > 3 && JS_ToFloat64(ctx, &gain, argv[3])) gain = 1;
    int16_t *out = (int16_t *)ob;
    int64_t frames = (int64_t)(olen / 2), w0 = (int64_t)start_d, w1 = w0 + frames;
    if (frames <= 0) return JS_NewInt32(ctx, 0);
    int32_t *acc = calloc((size_t)frames, sizeof(int32_t));
    if (!acc) return JS_NewInt32(ctx, -1);
    int alive = 0;
    for (int64_t i = 0; i < nv; i++) {
        JSValue v = JS_GetPropertyUint32(ctx, argv[1], (uint32_t)i);
        if (!JS_IsObject(v)) { JS_FreeValue(ctx, v); continue; }
        int64_t vs = (int64_t)obj_num(ctx, v, "start", 0), ve = (int64_t)obj_num(ctx, v, "end", 0);
        if (ve > w1) alive++;
        int64_t from = vs > w0 ? vs : w0, to = ve < w1 ? ve : w1;
        JSValue tv = JS_GetPropertyStr(ctx, v, "table");
        uint8_t *tb = NULL;
        size_t tlen = 0, tbpe = 0;
        int ok = typed_bytes(ctx, tv, &tb, &tlen, &tbpe) && tbpe == 2 && tlen / 2 >= 2 && tlen / 2 <= 65536;
        JS_FreeValue(ctx, tv);
        if (!ok || from >= to) { JS_FreeValue(ctx, v); continue; }
        const int16_t *t = (const int16_t *)tb;
        uint32_t n = (uint32_t)(tlen / 2 - 1), lim = n << 16;
        double phase = obj_num(ctx, v, "phase", 0), step = obj_num(ctx, v, "step", 0);
        double env = obj_num(ctx, v, "env", 1), mul = obj_num(ctx, v, "envMul", 1);
        double amp = obj_num(ctx, v, "amp", 1) * gain;
        int64_t attack = (int64_t)obj_num(ctx, v, "attack", 0);
        if (env < 0) env = 0; else if (env > 1.9) env = 1.9;
        if (mul < 0) mul = 0; else if (mul > 1) mul = 1;
        if (phase < 0 || phase >= n) phase = 0;
        uint32_t ph = (uint32_t)(phase * 65536.0), st = (uint32_t)((uint64_t)(step * 65536.0 + 0.5) % lim);
        int32_t e = (int32_t)(env * 1073741824.0), m = (int32_t)(mul * 1073741824.0);
        int64_t a16 = (int64_t)(amp * 65536.0);
        for (int64_t f = from; f < to; f++) {
            uint32_t k = ph >> 16;
            int32_t s0 = t[k], s = s0 + (int32_t)(((int64_t)(t[k + 1] - s0) * (int32_t)(ph & 0xffff)) >> 16);
            int64_t g = ((int64_t)e * a16) >> 30; /* env * amp * gain, Q16 */
            int64_t age = f - vs;
            if (attack > 0 && age < attack) g = g * age / attack;
            acc[f - w0] += (int32_t)(((int64_t)s * g) >> 16);
            ph += st;
            if (ph >= lim) ph -= lim;
            e = (int32_t)(((int64_t)e * m + (1 << 29)) >> 30);
        }
        JS_SetPropertyStr(ctx, v, "phase", JS_NewFloat64(ctx, ph / 65536.0));
        JS_SetPropertyStr(ctx, v, "env", JS_NewFloat64(ctx, e / 1073741824.0));
        JS_FreeValue(ctx, v);
    }
    for (int64_t f = 0; f < frames; f++) {
        int32_t s = out[f] + acc[f];
        out[f] = (int16_t)(s > 32767 ? 32767 : s < -32768 ? -32768 : s);
    }
    free(acc);
    return JS_NewInt32(ctx, alive);
}

static JSValue js_midi_gain(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    double g = 1.0;
    if (argc < 2 || JS_ToFloat64(ctx, &g, argv[1]) || !(g >= 0)) return JS_UNDEFINED;
    pthread_mutex_lock(&g_midi_lock);
    MidiSynth *s = midi_get(ctx, argv[0]);
    if (s) s->gain = (float)g;
    pthread_mutex_unlock(&g_midi_lock);
    return JS_UNDEFINED;
}

static JSValue js_midi_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    pthread_mutex_lock(&g_midi_lock);
    MidiSynth *s = midi_get(ctx, argv[0]);
    if (s) { tsf_close(s->f); s->f = NULL; }  /* the slot's struct is reused */
    pthread_mutex_unlock(&g_midi_lock);
    return JS_UNDEFINED;
}

static uint32_t rd_le32(const uint8_t *p) {
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

static JSValue typed_copy(JSContext *ctx, const void *data, size_t len, JSTypedArrayEnum type) {
    JSValue ab = JS_NewArrayBufferCopy(ctx, (const uint8_t *)data, len);
    if (JS_IsException(ab)) return ab;
    JSValue targs[3] = { ab, JS_UNDEFINED, JS_UNDEFINED };
    JSValue ta = JS_NewTypedArray(ctx, 3, (JSValueConst *)targs, type);
    JS_FreeValue(ctx, ab);
    return ta;
}

static JSValue js_midi_parse_file(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    uint8_t *p = NULL;
    size_t n = 0, bpe = 0;
    if (argc < 1 || !typed_bytes(ctx, argv[0], &p, &n, &bpe) || bpe != 1) return JS_NULL;
    /* RIFF RMID (.rmi): the SMF is the 'data' chunk. */
    if (n >= 12 && !memcmp(p, "RIFF", 4) && !memcmp(p + 8, "RMID", 4)) {
        size_t at = 12;
        uint8_t *smf = NULL;
        size_t smf_len = 0;
        while (at + 8 <= n) {
            uint32_t clen = rd_le32(p + at + 4);
            if (!memcmp(p + at, "data", 4)) {
                smf = p + at + 8;
                smf_len = clen <= n - at - 8 ? clen : n - at - 8;
                break;
            }
            if (clen > n - at - 8) break;
            at += 8 + clen + (clen & 1);
        }
        if (!smf) return JS_NULL;
        p = smf; n = smf_len;
    }
    if (n < 14 || memcmp(p, "MThd", 4) || n > 0x7FFFFFFF) return JS_NULL;
    tml_message *first = tml_load_memory(p, (int)n);
    if (!first) return JS_NULL;
    size_t count = 0;
    for (tml_message *m = first; m; m = m->next)
        if (m->type >= 0x80 && m->type <= 0xE0) count++;
    double *ms = malloc((count ? count : 1) * sizeof(double));
    uint32_t *msg = malloc((count ? count : 1) * sizeof(uint32_t));
    if (!ms || !msg) { free(ms); free(msg); tml_free(first); return JS_NULL; }
    size_t i = 0;
    for (tml_message *m = first; m; m = m->next) {
        if (m->type < 0x80 || m->type > 0xE0) continue;
        uint32_t d1 = 0, d2 = 0;
        if (m->type == TML_PITCH_BEND) {
            d1 = m->pitch_bend & 0x7F;
            d2 = (m->pitch_bend >> 7) & 0x7F;
        } else {
            d1 = (uint8_t)m->key & 0x7F;
            if (m->type != TML_PROGRAM_CHANGE && m->type != TML_CHANNEL_PRESSURE)
                d2 = (uint8_t)m->velocity & 0x7F;
        }
        ms[i] = m->time;
        msg[i] = (uint32_t)(m->type | (m->channel & 0x0F)) | d1 << 8 | d2 << 16;
        i++;
    }
    unsigned int length_ms = 0;
    tml_get_info(first, NULL, NULL, NULL, NULL, &length_ms);
    tml_free(first);
    JSValue res = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, res, "ms", typed_copy(ctx, ms, count * sizeof(double), JS_TYPED_ARRAY_FLOAT64));
    JS_SetPropertyStr(ctx, res, "msg", typed_copy(ctx, msg, count * sizeof(uint32_t), JS_TYPED_ARRAY_UINT32));
    JS_SetPropertyStr(ctx, res, "lengthMs", JS_NewFloat64(ctx, length_ms));
    free(ms);
    free(msg);
    return res;
}

void install_env_midi(JSContext *ctx, JSValue env) {
    JSValue m = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, m, "load", JS_NewCFunction(ctx, js_midi_load, "load", 1));
    JS_SetPropertyStr(ctx, m, "error", JS_NewCFunction(ctx, js_midi_error, "error", 0));
    JS_SetPropertyStr(ctx, m, "send", JS_NewCFunction(ctx, js_midi_send, "send", 4));
    JS_SetPropertyStr(ctx, m, "sysex", JS_NewCFunction(ctx, js_midi_sysex, "sysex", 2));
    JS_SetPropertyStr(ctx, m, "reset", JS_NewCFunction(ctx, js_midi_reset, "reset", 1));
    JS_SetPropertyStr(ctx, m, "render", JS_NewCFunction(ctx, js_midi_render, "render", 4));
    JS_SetPropertyStr(ctx, m, "voices", JS_NewCFunction(ctx, js_midi_voices, "voices", 4));
    JS_SetPropertyStr(ctx, m, "gain", JS_NewCFunction(ctx, js_midi_gain, "gain", 2));
    JS_SetPropertyStr(ctx, m, "close", JS_NewCFunction(ctx, js_midi_close, "close", 1));
    JS_SetPropertyStr(ctx, m, "parseFile", JS_NewCFunction(ctx, js_midi_parse_file, "parseFile", 1));
    JS_SetPropertyStr(ctx, env, "midi", m);
}
