/* env.audio on bare metal: the file player lib/_player.js drives (the same
 * contract as iOS AudioPlayer.m), on mixer source 3 (audio.zig).
 *
 *   play(path) -> handle        one file; 0 + status().error on failure
 *   queue(tracks, i) -> handle  [{path, stream}], from i; a finished
 *                               non-stream track moves on to the next
 *   pause() resume() stop() seek(ms) volume(0..1)
 *   status() -> {handle, queueOwned, index, volume, playing, buffering,
 *                position, duration, ended, error, tuning}  (ms)
 *
 * Formats: WAV (PCM 8/16-bit, mono/stereo, any rate) and MP3 (minimp3,
 * vendor/minimp3/, CC0), mixed down to mono and resampled to 44.1 kHz
 * (linear, Q16). A path is a file in the ramfs (VIBE_DATA/music is on the
 * data partition); an http(s) URL is fetched whole through http.zig first
 * (buffering until it lands, 8 MiB cap), so radio streams, which never end,
 * do not play. Decoding runs on the main loop (bm_player_pump, from
 * pcm_js.pump), keeping the 1.5 s source ring full, and never more than
 * DECODE_MS of it per call so input and rendering keep going. The file is
 * copied when it opens: a rewrite of the ramfs node cannot pull the data
 * out from under the decoder. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "engine.h"

#define MINIMP3_IMPLEMENTATION
#define MINIMP3_NO_SIMD
#define MINIMP3_ONLY_MP3
#include "minimp3.h"

/* pcm_js.zig */
int bm_player_file(const char *path, const uint8_t **data, size_t *len);
int bm_player_open(void);
void bm_player_close(void);
uint32_t bm_player_room(void);
uint32_t bm_player_queued(void);
size_t bm_player_write(const int16_t *pcm, size_t n);
void bm_player_gain(int q8);
uint32_t bm_player_millis(void);
/* http.zig */
int bm_http_start(const char *url, const char *method, const char *headers, size_t headers_len,
                  const char *body, size_t body_len);
int bm_http_result(int id, int *status, const char **body, size_t *len, const char **err);
void bm_http_release(int id);

#define OUT_RATE 44100
#define DECODE_MS 30
#define MAX_TRACKS 256

enum { FMT_NONE, FMT_WAV, FMT_MP3 };

static struct {
    /* the queue */
    char *paths[MAX_TRACKS];
    int stream[MAX_TRACKS];
    int ntracks, index, owned;
    int handle, generation;
    double volume;
    /* transport */
    int playing;   /* wants playback */
    int ended;
    int buffering; /* http fetch in flight */
    int http_id;
    char error[160];
    /* the open file */
    uint8_t *file;
    size_t file_len;
    int fmt;
    unsigned rate, channels;
    uint64_t total_frames; /* source frames, 0 = unknown */
    /* WAV */
    size_t data_off, data_len;
    unsigned bits;
    /* MP3: frame index for duration and seek */
    uint32_t *frame_off;
    uint32_t nframes, next_frame;
    mp3dec_t mp3;
    /* decoded source frames waiting for the resampler (mono) */
    int16_t pend[MINIMP3_MAX_SAMPLES_PER_FRAME];
    int npend, pend_pos;
    uint64_t src_pos;  /* source frames decoded so far */
    int eof;
    /* resampler (Q16 position between prev and cur) */
    uint32_t frac, step;
    int16_t prev, cur;
    int primed;
    /* position */
    uint64_t base_out; /* output frames at the decode start point */
    uint64_t fed;      /* output frames written since then */
    uint64_t paused_ms; /* position while paused, stopped or buffering */
} P = {.volume = 1.0, .http_id = -1};

static void set_error(const char *msg) {
    strncpy(P.error, msg ? msg : "", sizeof(P.error) - 1);
    P.error[sizeof(P.error) - 1] = 0;
}

static void close_file(void) {
    free(P.file);
    free(P.frame_off);
    P.file = NULL;
    P.frame_off = NULL;
    P.file_len = 0;
    P.fmt = FMT_NONE;
    P.nframes = P.next_frame = 0;
    P.total_frames = 0;
    P.npend = P.pend_pos = 0;
    P.eof = 0;
    if (P.http_id >= 0) bm_http_release(P.http_id);
    P.http_id = -1;
    P.buffering = 0;
}

static uint32_t rd16(const uint8_t *p) { return p[0] | p[1] << 8; }
static uint32_t rd32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

static int open_wav(void) {
    const uint8_t *b = P.file;
    size_t n = P.file_len, off = 12;
    int have_fmt = 0;
    while (off + 8 <= n) {
        uint32_t id = rd32(b + off), len = rd32(b + off + 4);
        size_t body = off + 8;
        if (id == 0x20746d66 /* "fmt " */ && len >= 16 && body + 16 <= n) {
            unsigned tag = rd16(b + body);
            P.channels = rd16(b + body + 2);
            P.rate = rd32(b + body + 4);
            P.bits = rd16(b + body + 14);
            if (tag == 0xFFFE && len >= 26) tag = rd16(b + body + 24); /* WAVE_FORMAT_EXTENSIBLE */
            if (tag != 1 || (P.bits != 8 && P.bits != 16) || P.channels < 1 || P.channels > 8 || !P.rate) {
                set_error("Unsupported WAV (PCM 8/16-bit only)");
                return 0;
            }
            have_fmt = 1;
        } else if (id == 0x61746164 /* "data" */ && have_fmt) {
            P.data_off = body;
            P.data_len = len <= n - body ? len : n - body;
            P.total_frames = P.data_len / (P.channels * (P.bits / 8));
            P.fmt = FMT_WAV;
            return 1;
        }
        off = body + len + (len & 1);
    }
    set_error("Not a playable WAV");
    return 0;
}

static int open_mp3(void) {
    mp3dec_frame_info_t info;
    uint32_t cap = 1024;
    size_t off = 0;
    P.frame_off = malloc(cap * sizeof(uint32_t));
    if (!P.frame_off) return 0;
    mp3dec_init(&P.mp3);
    /* Header walk only (pcm NULL): offsets of every frame, the rate, the
     * length. Garbage and ID3 tags before a frame are skipped by minimp3. */
    while (off < P.file_len) {
        int samples = mp3dec_decode_frame(&P.mp3, P.file + off, (int)(P.file_len - off), NULL, &info);
        if (!info.frame_bytes) break;
        if (samples > 0) {
            if (!P.nframes) { P.rate = info.hz; P.channels = info.channels; }
            if (P.nframes == cap) {
                uint32_t *g = realloc(P.frame_off, cap * 2 * sizeof(uint32_t));
                if (!g) break;
                P.frame_off = g;
                cap *= 2;
            }
            P.frame_off[P.nframes++] = (uint32_t)(off + info.frame_offset);
            P.total_frames += samples;
        }
        off += info.frame_bytes;
    }
    if (!P.nframes || !P.rate) {
        set_error("Not a playable MP3");
        return 0;
    }
    mp3dec_init(&P.mp3);
    P.fmt = FMT_MP3;
    return 1;
}

static int has_ext(const char *s, const char *ext) {
    size_t a = strlen(s), b = strlen(ext);
    if (a < b) return 0;
    for (size_t i = 0; i < b; i++) {
        char c = s[a - b + i];
        if (c >= 'A' && c <= 'Z') c += 32;
        if (c != ext[i]) return 0;
    }
    return 1;
}

/* Take ownership of `bytes` and open it. */
static int open_bytes(uint8_t *bytes, size_t len, const char *name) {
    P.file = bytes;
    P.file_len = len;
    int ok;
    if (len >= 12 && !memcmp(bytes, "RIFF", 4) && !memcmp(bytes + 8, "WAVE", 4)) ok = open_wav();
    else if (has_ext(name, ".mp3") || (len >= 3 && !memcmp(bytes, "ID3", 3)) ||
             (len >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)) ok = open_mp3();
    else {
        set_error("Unsupported audio format (WAV and MP3 play here)");
        ok = 0;
    }
    if (!ok) close_file();
    return ok;
}

static void reset_decode(uint64_t src_frame) {
    P.npend = P.pend_pos = 0;
    P.eof = 0;
    P.frac = 0;
    P.primed = 0;
    P.step = (uint32_t)(((uint64_t)P.rate << 16) / OUT_RATE);
    if (P.fmt == FMT_MP3) {
        /* frames are 1152 samples (576 for MPEG-2 LSF); find the one holding src_frame */
        uint64_t per = P.nframes ? P.total_frames / P.nframes : 1152;
        uint32_t k = per ? (uint32_t)(src_frame / per) : 0;
        if (k >= P.nframes) k = P.nframes;
        P.next_frame = k;
        src_frame = (uint64_t)k * per;
        mp3dec_init(&P.mp3);
    } else if (P.fmt == FMT_WAV && src_frame > P.total_frames) {
        src_frame = P.total_frames;
    }
    P.src_pos = src_frame;
    P.base_out = P.rate ? src_frame * OUT_RATE / P.rate : 0;
    P.fed = 0;
}

/* Fill pend[] with the next mono source frames. 0 at the end. */
static int decode_more(void) {
    if (P.fmt == FMT_WAV) {
        unsigned bpf = P.channels * (P.bits / 8);
        uint64_t left = P.total_frames - P.src_pos;
        int n = left < 1152 ? (int)left : 1152;
        const uint8_t *p = P.file + P.data_off + P.src_pos * bpf;
        for (int i = 0; i < n; i++, p += bpf) {
            int32_t sum = 0;
            for (unsigned c = 0; c < P.channels; c++)
                sum += P.bits == 16 ? (int16_t)rd16(p + 2 * c) : ((int)p[c] - 128) << 8;
            P.pend[i] = (int16_t)(sum / (int)P.channels);
        }
        P.src_pos += n;
        P.npend = n;
        P.pend_pos = 0;
        return n;
    }
    if (P.fmt == FMT_MP3) {
        static int16_t pcm[MINIMP3_MAX_SAMPLES_PER_FRAME];
        while (P.next_frame < P.nframes) {
            mp3dec_frame_info_t info;
            uint32_t off = P.frame_off[P.next_frame];
            uint32_t end = P.next_frame + 1 < P.nframes ? P.frame_off[P.next_frame + 1] : (uint32_t)P.file_len;
            /* hand minimp3 a little past the frame so it can check the next header */
            uint32_t lim = end + 4 <= P.file_len ? end + 4 : (uint32_t)P.file_len;
            int n = mp3dec_decode_frame(&P.mp3, P.file + off, (int)(lim - off), pcm, &info);
            P.next_frame++;
            if (n <= 0) continue;
            if (info.channels == 2)
                for (int i = 0; i < n; i++) P.pend[i] = (int16_t)(((int32_t)pcm[2 * i] + pcm[2 * i + 1]) >> 1);
            else
                memcpy(P.pend, pcm, (size_t)n * 2);
            P.src_pos += n;
            P.npend = n;
            P.pend_pos = 0;
            return n;
        }
    }
    return 0;
}

static int next_source_sample(int16_t *out) {
    if (P.pend_pos >= P.npend && !decode_more()) return 0;
    *out = P.pend[P.pend_pos++];
    return 1;
}

/* Resample into out[0..max): returns frames produced; sets eof at the end. */
static int resample(int16_t *out, int max) {
    int n = 0;
    if (!P.primed) {
        if (!next_source_sample(&P.prev) || !next_source_sample(&P.cur)) { P.eof = 1; return 0; }
        P.primed = 1;
    }
    while (n < max) {
        out[n++] = (int16_t)(P.prev + (((int32_t)(P.cur - P.prev) * (int32_t)(P.frac >> 1)) >> 15));
        P.frac += P.step;
        while (P.frac >= 0x10000) {
            P.frac -= 0x10000;
            P.prev = P.cur;
            if (!next_source_sample(&P.cur)) { P.eof = 1; return n; }
        }
    }
    return n;
}


static int start_track(int idx, uint64_t at_ms);

static void finish_track(void) {
    if (P.owned && P.ntracks > 0 && !P.stream[P.index] && P.playing) {
        start_track((P.index + 1) % P.ntracks, 0);
        return;
    }
    P.ended = 1;
    P.playing = 0;
    bm_player_close();
}

static int begin_playback(uint64_t at_ms) {
    reset_decode(P.rate ? at_ms * P.rate / 1000 : 0);
    bm_player_gain((int)(P.volume * 256 + 0.5));
    if (P.playing && !bm_player_open()) {
        set_error("No sound card");
        P.playing = 0;
        return 0;
    }
    return 1;
}

static int start_track(int idx, uint64_t at_ms) {
    bm_player_close();
    close_file();
    set_error("");
    P.ended = 0;
    if (idx < 0 || idx >= P.ntracks) return 0;
    P.index = idx;
    const char *path = P.paths[idx];
    if (!strncmp(path, "http://", 7) || !strncmp(path, "https://", 8)) {
        if (P.stream[idx]) {
            set_error("Live streams do not play on this host");
            P.playing = 0;
            return 0;
        }
        P.http_id = bm_http_start(path, "GET", NULL, 0, NULL, 0);
        if (P.http_id < 0) {
            set_error("Network busy");
            P.playing = 0;
            return 0;
        }
        P.buffering = 1;
        P.paused_ms = at_ms;
        return 1;
    }
    const uint8_t *data = NULL;
    size_t len = 0;
    if (!bm_player_file(path, &data, &len) || !len) {
        set_error("File not found");
        P.playing = 0;
        return 0;
    }
    uint8_t *copy = malloc(len);
    if (!copy) {
        set_error("Out of memory");
        P.playing = 0;
        return 0;
    }
    memcpy(copy, data, len);
    if (!open_bytes(copy, len, path)) {
        P.playing = 0;
        return 0;
    }
    return begin_playback(at_ms);
}

static uint64_t position_ms(void) {
    if (!P.file || !P.playing) return P.paused_ms;
    uint64_t out = P.base_out + P.fed;
    uint32_t q = bm_player_queued();
    out = out > q ? out - q : 0;
    return out * 1000 / OUT_RATE;
}

static uint64_t duration_ms(void) { return P.rate ? P.total_frames * 1000 / P.rate : 0; }

/* Main loop (pcm_js.pump): finish an http fetch, keep the ring full. */
void bm_player_pump(void) {
    if (P.buffering && P.http_id >= 0) {
        int status = 0;
        const char *body = NULL, *err = NULL;
        size_t len = 0;
        if (!bm_http_result(P.http_id, &status, &body, &len, &err)) return;
        uint8_t *copy = NULL;
        if (!err && status == 200 && len) {
            copy = malloc(len);
            if (copy) memcpy(copy, body, len);
        }
        bm_http_release(P.http_id);
        P.http_id = -1;
        P.buffering = 0;
        if (!copy) {
            set_error(err ? err : status != 200 ? "Download failed" : "Out of memory");
            P.playing = 0;
            return;
        }
        if (!open_bytes(copy, len, P.paths[P.index])) {
            P.playing = 0;
            return;
        }
        if (P.playing) begin_playback(P.paused_ms);
        else reset_decode(P.rate ? P.paused_ms * P.rate / 1000 : 0);
        return;
    }
    if (!P.playing || !P.file) return;
    uint32_t t0 = bm_player_millis();
    int16_t buf[1024];
    while (!P.eof && bm_player_room() >= 1024) {
        int n = resample(buf, 1024);
        if (n > 0) P.fed += bm_player_write(buf, (size_t)n);
        if (bm_player_millis() - t0 >= DECODE_MS) break;
    }
    if (P.eof && bm_player_queued() == 0) finish_track();
}

/* ---- JS -------------------------------------------------------------------- */

static void clear_queue(void) {
    for (int i = 0; i < P.ntracks; i++) free(P.paths[i]);
    P.ntracks = 0;
    P.index = 0;
    P.owned = 0;
}

static int add_track(JSContext *ctx, JSValueConst path, int stream) {
    if (P.ntracks >= MAX_TRACKS) return 0;
    const char *s = JS_ToCString(ctx, path);
    char *dup = NULL;
    /* env.fs's path rules: VIBE_DATA/... (the Android literal) and relative
     * paths land in /vibe/data. URLs pass through. */
    if (s && *s && !strstr(s, "://")) dup = resolve_env_fs_path(runner(ctx), s, 1);
    if (!dup) dup = strdup(s ? s : "");
    if (s) JS_FreeCString(ctx, s);
    if (!dup) return 0;
    P.paths[P.ntracks] = dup;
    P.stream[P.ntracks++] = stream;
    return 1;
}

static void drop_all(void) {
    bm_player_close();
    close_file();
    clear_queue();
    P.playing = 0;
    P.ended = 0;
    P.paused_ms = 0;
    set_error("");
}

static JSValue start_queue(JSContext *ctx, int idx) {
    P.handle = ++P.generation;
    P.playing = 1;
    P.paused_ms = 0;
    if (!start_track(idx, 0)) return JS_NewInt32(ctx, 0);
    return JS_NewInt32(ctx, P.handle);
}

static JSValue js_audio_play(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    drop_all();
    if (argc < 1 || !add_track(ctx, argv[0], 0)) {
        set_error("Bad path");
        return JS_NewInt32(ctx, 0);
    }
    return start_queue(ctx, 0);
}

static JSValue js_audio_queue(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    drop_all();
    int32_t idx = 0, n = 0;
    if (argc > 1) JS_ToInt32(ctx, &idx, argv[1]);
    if (argc > 0) {
        JSValue lenv = JS_GetPropertyStr(ctx, argv[0], "length");
        JS_ToInt32(ctx, &n, lenv);
        JS_FreeValue(ctx, lenv);
    }
    for (int32_t i = 0; i < n && P.ntracks < MAX_TRACKS; i++) {
        JSValue t = JS_GetPropertyUint32(ctx, argv[0], (uint32_t)i);
        JSValue p = JS_GetPropertyStr(ctx, t, "path");
        JSValue st = JS_GetPropertyStr(ctx, t, "stream");
        add_track(ctx, p, JS_ToBool(ctx, st) > 0);
        JS_FreeValue(ctx, st);
        JS_FreeValue(ctx, p);
        JS_FreeValue(ctx, t);
    }
    if (!P.ntracks) {
        set_error("Empty queue");
        return JS_NewInt32(ctx, 0);
    }
    P.owned = 1;
    if (idx < 0 || idx >= P.ntracks) idx = 0;
    return start_queue(ctx, idx);
}

static JSValue js_audio_pause(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)ctx; (void)this_val; (void)argc; (void)argv;
    if (P.playing) {
        P.paused_ms = position_ms();
        bm_player_close();
        P.playing = 0;
    }
    return JS_TRUE;
}

static JSValue js_audio_resume(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    if (P.playing) return JS_TRUE;
    if (!P.file && !P.buffering && !P.ntracks) return JS_FALSE;
    P.playing = 1;
    if (P.buffering) return JS_TRUE;
    if (P.ended) P.paused_ms = 0;
    P.ended = 0;
    if (!P.file) return JS_NewBool(ctx, start_track(P.index, P.paused_ms));
    return JS_NewBool(ctx, begin_playback(P.paused_ms));
}

static JSValue js_audio_stop(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)ctx; (void)this_val; (void)argc; (void)argv;
    drop_all();
    P.handle = 0;
    return JS_UNDEFINED;
}

static JSValue js_audio_seek(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    double ms = 0;
    if (argc < 1 || JS_ToFloat64(ctx, &ms, argv[0]) || !(ms >= 0)) return JS_FALSE;
    uint64_t dur = duration_ms();
    if (dur && ms > (double)dur) ms = (double)dur;
    P.paused_ms = (uint64_t)ms;
    if (P.file && P.playing) {
        bm_player_close();
        P.ended = 0;
        begin_playback(P.paused_ms);
    }
    return JS_TRUE;
}

static JSValue js_audio_volume(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    double v = 1;
    if (argc < 1 || JS_ToFloat64(ctx, &v, argv[0]) || !(v >= 0)) return JS_FALSE;
    P.volume = v > 1 ? 1 : v;
    bm_player_gain((int)(P.volume * 256 + 0.5));
    return JS_TRUE;
}

static JSValue js_audio_status(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    JSValue o = JS_NewObject(ctx);
    int failed = P.error[0] != 0;
    JS_SetPropertyStr(ctx, o, "handle", JS_NewInt32(ctx, (P.file || P.ntracks || P.buffering) ? P.handle : 0));
    JS_SetPropertyStr(ctx, o, "queueOwned", JS_NewBool(ctx, P.owned));
    JS_SetPropertyStr(ctx, o, "index", JS_NewInt32(ctx, P.index));
    JS_SetPropertyStr(ctx, o, "volume", JS_NewFloat64(ctx, P.volume));
    JS_SetPropertyStr(ctx, o, "playing", JS_NewBool(ctx, P.playing && !failed && !P.ended));
    JS_SetPropertyStr(ctx, o, "buffering", JS_NewBool(ctx, P.playing && P.buffering));
    JS_SetPropertyStr(ctx, o, "position", JS_NewFloat64(ctx, (double)position_ms()));
    JS_SetPropertyStr(ctx, o, "duration", JS_NewFloat64(ctx, (double)duration_ms()));
    JS_SetPropertyStr(ctx, o, "tuning", JS_FALSE);
    JS_SetPropertyStr(ctx, o, "ended", JS_NewBool(ctx, P.ended));
    JS_SetPropertyStr(ctx, o, "error", failed ? JS_NewString(ctx, P.error) : JS_NULL);
    return o;
}

/* pcm_js.install, only when a sound card was found. */
void bm_player_install(JSContext *ctx, JSValue env) {
    JSValue a = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, a, "play", JS_NewCFunction(ctx, js_audio_play, "play", 1));
    JS_SetPropertyStr(ctx, a, "queue", JS_NewCFunction(ctx, js_audio_queue, "queue", 2));
    JS_SetPropertyStr(ctx, a, "pause", JS_NewCFunction(ctx, js_audio_pause, "pause", 0));
    JS_SetPropertyStr(ctx, a, "resume", JS_NewCFunction(ctx, js_audio_resume, "resume", 0));
    JS_SetPropertyStr(ctx, a, "stop", JS_NewCFunction(ctx, js_audio_stop, "stop", 0));
    JS_SetPropertyStr(ctx, a, "seek", JS_NewCFunction(ctx, js_audio_seek, "seek", 1));
    JS_SetPropertyStr(ctx, a, "volume", JS_NewCFunction(ctx, js_audio_volume, "volume", 1));
    JS_SetPropertyStr(ctx, a, "status", JS_NewCFunction(ctx, js_audio_status, "status", 0));
    JS_SetPropertyStr(ctx, env, "audio", a);
}
