/* The native PCM sink (BerrryHost.pcm_*, hosts/ios/PCMPlayer.h) on the Mac,
 * for the wine guest's C mixer (engine/wine/wine_audio.c): the iOS sink
 * without AVAudioSession (macOS has none). An AVAudioSourceNode pulls 44.1 kHz
 * mono from a lock-free ring the mixer thread fills; the render block reads
 * only the ring and atomics. Linked by scripts/build-mac.sh; replaces the weak
 * no-sink stubs in AppleHostStubs.m. */
#import <AVFoundation/AVFoundation.h>
#include <stdatomic.h>
#include <mach/mach_time.h>
#include <pthread.h>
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
        NSError *error = nil;
        AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:44100 channels:1];
        n_node = [[AVAudioSourceNode alloc] initWithFormat:format renderBlock:^OSStatus(BOOL *silence, const AudioTimeStamp *ts, AVAudioFrameCount n, AudioBufferList *abl) {
            float *out = (float *)abl->mBuffers[0].mData;
            uint64_t rd = atomic_load_explicit(&n_rd, memory_order_relaxed);
            uint64_t wr = atomic_load_explicit(&n_wr, memory_order_acquire);
            uint64_t have = wr - rd, take = have < n ? have : n;
            for (uint64_t i = 0; i < take; i++) out[i] = n_ring[(rd + i) & (NRING - 1)] * (1.0f / 32768);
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
