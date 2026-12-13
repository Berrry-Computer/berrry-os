/* The native PCM sink (BerrryHost.pcm_*, hosts/ios/PCMPlayer.h) on the Mac,
 * for the wine guest's C mixer (engine/wine/wine_audio.c): the iOS sink
 * without AVAudioSession (macOS has none). An AVAudioSourceNode pulls 44.1 kHz
 * mono from a lock-free ring the mixer thread fills; the render block reads
 * only the ring and atomics. Linked by scripts/build-mac.sh; replaces the weak
 * no-sink stubs in AppleHostStubs.m. */
#import <AVFoundation/AVFoundation.h>
#include <stdatomic.h>
#include <mach/mach_time.h>
#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include "../ios/PCMPlayer.h"

#define NRING (1 << 16) /* frames, ~1.5 s */
static int16_t n_ring[NRING];
static _Atomic uint64_t n_wr, n_rd, n_pulled;
static _Atomic uint64_t n_cb_host, n_cb_pulled;   /* the last render: host time, n_pulled after it */
static _Atomic int n_failed;
static AVAudioEngine *n_engine;
static AVAudioSourceNode *n_node;
static id n_observer;
static double n_latency_frames, n_io_frames;
static uint64_t n_heard;
static mach_timebase_info_data_t n_tb;

static double host_ms(uint64_t t) { return (double)t * n_tb.numer / n_tb.denom / 1e6; }

/* BERRRY_PCM_CAPTURE=<path>: a test hears nothing and still proves what
 * reached CoreAudio. The engine runs as usual with its main mixer at volume
 * 0; the render block also copies every frame it hands over into a
 * preallocated buffer and counts underruns (frames it had to fill with
 * silence after the stream started). At exit <path>.wav holds the stream as
 * CoreAudio pulled it and <path>.json the counts and levels. */
#define CAP_MAX (44100 * 600)  /* 10 minutes */
static int16_t *c_buf;
static _Atomic uint64_t c_n, c_short_frames, c_short_events, c_delivered, c_callbacks;
static _Atomic int c_peak;
static _Atomic int c_started;
static char c_path[1024];
static void cap_write(void) {
    if (!c_buf) return;
    uint64_t n = atomic_load(&c_n);
    char p[1100];
    snprintf(p, sizeof p, "%s.wav", c_path);
    FILE *f = fopen(p, "wb");
    if (f) {
        uint32_t bytes = (uint32_t)(n * 2), rate = 44100, brate = 88200, fmt = 16, riff = 36 + bytes;
        uint16_t pcm = 1, ch = 1, align = 2, bits = 16;
        fwrite("RIFF", 1, 4, f); fwrite(&riff, 4, 1, f); fwrite("WAVEfmt ", 1, 8, f);
        fwrite(&fmt, 4, 1, f); fwrite(&pcm, 2, 1, f); fwrite(&ch, 2, 1, f); fwrite(&rate, 4, 1, f);
        fwrite(&brate, 4, 1, f); fwrite(&align, 2, 1, f); fwrite(&bits, 2, 1, f);
        fwrite("data", 1, 4, f); fwrite(&bytes, 4, 1, f); fwrite(c_buf, 2, (size_t)n, f);
        fclose(f);
    }
    double sum = 0; uint64_t nz = 0;
    for (uint64_t i = 0; i < n; i++) { sum += (double)c_buf[i] * c_buf[i]; if (c_buf[i]) nz++; }
    snprintf(p, sizeof p, "%s.json", c_path);
    f = fopen(p, "w");
    if (f) {
        fprintf(f, "{\"frames_pulled\":%llu,\"frames_delivered\":%llu,\"underrun_frames\":%llu,"
                   "\"underrun_events\":%llu,\"callbacks\":%llu,\"nonzero_frames\":%llu,"
                   "\"peak\":%d,\"rms\":%.1f,\"seconds\":%.2f}\n",
            (unsigned long long)n, (unsigned long long)atomic_load(&c_delivered),
            (unsigned long long)atomic_load(&c_short_frames), (unsigned long long)atomic_load(&c_short_events),
            (unsigned long long)atomic_load(&c_callbacks), (unsigned long long)nz,
            atomic_load(&c_peak), n ? sqrt(sum / (double)n) : 0.0, n / 44100.0);
        fclose(f);
    }
}
static void cap_init(void) {
    const char *p = getenv("BERRRY_PCM_CAPTURE");
    if (!p || !*p || c_buf) return;
    snprintf(c_path, sizeof c_path, "%s", p);
    c_buf = calloc(CAP_MAX, sizeof(int16_t));
    atexit(cap_write);
}
/* In the render block: what it delivered this callback (take of n frames). */
static inline void cap_frames(const int16_t *ring, uint64_t rd, uint64_t take, uint64_t n) {
    if (!c_buf) return;
    atomic_fetch_add_explicit(&c_callbacks, 1, memory_order_relaxed);
    if (take) atomic_store_explicit(&c_started, 1, memory_order_relaxed);
    if (!atomic_load_explicit(&c_started, memory_order_relaxed)) return;
    uint64_t at = atomic_load_explicit(&c_n, memory_order_relaxed);
    int peak = atomic_load_explicit(&c_peak, memory_order_relaxed);
    for (uint64_t i = 0; i < n && at + i < CAP_MAX; i++) {
        int16_t v = i < take ? ring[(rd + i) & (NRING - 1)] : 0;
        c_buf[at + i] = v;
        int a = v < 0 ? -v : v;
        if (a > peak) peak = a;
    }
    atomic_store_explicit(&c_peak, peak, memory_order_relaxed);
    atomic_store_explicit(&c_n, at + n < CAP_MAX ? at + n : CAP_MAX, memory_order_relaxed);
    atomic_fetch_add_explicit(&c_delivered, take, memory_order_relaxed);
    if (take < n) {
        atomic_fetch_add_explicit(&c_short_frames, n - take, memory_order_relaxed);
        atomic_fetch_add_explicit(&c_short_events, 1, memory_order_relaxed);
    }
}

void berrry_pcm_native_close(void) {
    if (n_observer) { [NSNotificationCenter.defaultCenter removeObserver:n_observer]; n_observer = nil; }
    [n_engine stop];
    n_engine = nil; n_node = nil;
    atomic_store(&n_wr, 0); atomic_store(&n_rd, 0); atomic_store(&n_pulled, 0);
    atomic_store(&n_cb_host, 0); atomic_store(&n_cb_pulled, 0); n_heard = 0;
}

int berrry_pcm_native_open(void) {
    @autoreleasepool {
        berrry_pcm_native_close();
        if (!n_tb.denom) mach_timebase_info(&n_tb);
        atomic_store(&n_failed, 0);
        const char *mute = getenv("BERRRY_MUTE");
        if (mute && strcmp(mute, "0")) return 0;   // tests: no sink, the mixer runs on its clock
        cap_init();
        NSError *error = nil;
        AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:44100 channels:1];
        n_node = [[AVAudioSourceNode alloc] initWithFormat:format renderBlock:^OSStatus(BOOL *silence, const AudioTimeStamp *ts, AVAudioFrameCount n, AudioBufferList *abl) {
            float *out = (float *)abl->mBuffers[0].mData;
            uint64_t rd = atomic_load_explicit(&n_rd, memory_order_relaxed);
            uint64_t wr = atomic_load_explicit(&n_wr, memory_order_acquire);
            uint64_t have = wr - rd, take = have < n ? have : n;
            for (uint64_t i = 0; i < take; i++) out[i] = n_ring[(rd + i) & (NRING - 1)] * (1.0f / 32768);
            cap_frames(n_ring, rd, take, n);
            for (uint64_t i = take; i < n; i++) out[i] = 0;
            *silence = NO;
            atomic_store_explicit(&n_rd, rd + take, memory_order_release);
            uint64_t p = atomic_fetch_add_explicit(&n_pulled, n, memory_order_relaxed) + n;
            atomic_store_explicit(&n_cb_pulled, p, memory_order_relaxed);
            atomic_store_explicit(&n_cb_host, ts && (ts->mFlags & kAudioTimeStampHostTimeValid) ? ts->mHostTime : mach_absolute_time(), memory_order_release);
            return noErr;
        }];
        n_engine = [AVAudioEngine new];
        [n_engine attachNode:n_node];
        [n_engine connect:n_node to:n_engine.mainMixerNode format:format];
        if (c_buf) n_engine.mainMixerNode.outputVolume = 0;   // capture: silent speakers
        if (![n_engine startAndReturnError:&error]) {
            NSLog(@"[pcm-native] start: %@", error.localizedDescription);
            berrry_pcm_native_close();
            return 0;
        }
        // What is pulled now reaches the speaker after the output latency
        // plus one IO buffer (AVAudioEngine's default on the Mac: 512 frames).
        n_latency_frames = n_engine.outputNode.presentationLatency * 44100;
        n_io_frames = 512;
        n_observer = [NSNotificationCenter.defaultCenter addObserverForName:AVAudioEngineConfigurationChangeNotification
            object:n_engine queue:nil usingBlock:^(NSNotification *note) { (void)note; atomic_store(&n_failed, 1); }];
        NSLog(@"[pcm-native] start: latency %.1f ms, io %.1f ms", n_latency_frames / 44.1, n_io_frames / 44.1);
        return 1;
    }
}

int berrry_pcm_native_write(const int16_t *pcm, int n) {
    uint64_t wr = atomic_load_explicit(&n_wr, memory_order_relaxed);
    uint64_t rd = atomic_load_explicit(&n_rd, memory_order_acquire);
    uint64_t room = NRING - (wr - rd);
    int take = (uint64_t)n < room ? n : (int)room;
    for (int i = 0; i < take; i++) n_ring[(wr + (uint64_t)i) & (NRING - 1)] = pcm[i];
    atomic_store_explicit(&n_wr, wr + (uint64_t)take, memory_order_release);
    return take;
}

int berrry_pcm_native_status(uint64_t *heard, uint32_t *lead) {
    if (!n_engine || atomic_load(&n_failed) || !n_engine.isRunning) return 0;
    uint64_t host = atomic_load_explicit(&n_cb_host, memory_order_acquire);
    uint64_t at = atomic_load_explicit(&n_cb_pulled, memory_order_relaxed);
    uint64_t pulled = atomic_load(&n_pulled);
    double h = 0;
    if (host) {
        double dt = host_ms(mach_absolute_time()) - host_ms(host);
        if (dt < 0) dt = 0;
        h = (double)at - n_latency_frames - n_io_frames + dt * 44.1;
    }
    uint64_t hh = h > 0 ? (uint64_t)h : 0;
    if (hh > pulled) hh = pulled;
    if (hh < n_heard) hh = n_heard;
    n_heard = hh;
    *heard = hh;
    *lead = (uint32_t)(pulled - hh + (uint64_t)n_io_frames);
    return 1;
}

void berrry_pcm_native_thread_begin(void) {
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
}
