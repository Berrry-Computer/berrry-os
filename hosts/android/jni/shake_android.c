/* shake_android.c -- the native shake detector behind env.motion.shake
 * (BerrryHost.shake_config; lib/_shake.js, docs/shake-to-edit.md).
 *
 * An NDK sensor queue reads the accelerometer and does the spike math here,
 * so JS gets one __bus "shake" per shake and nothing per sample. The JS
 * listener it replaces (a SensorEventListener proxy) cost two JNI callbacks
 * and a JS thread wakeup per sample, ~34 a second on an idle A142.
 *
 * The queue is drained every SHAKE_DRAIN_MS by its own thread, never through
 * a polled looper: Android delivers the accelerometer at the fastest rate any
 * client asked for, whatever this one asks (the A142: 50 Hz, no batching,
 * from a system client), so a looper callback woke the glue thread ~52 times
 * a second. Events carry their own timestamps, so draining late counts the
 * window the same.
 *
 * Threads: attach/detach and pause on the glue thread, config on the JS
 * thread, the drain thread calls `fire`. One mutex covers the shared state.
 * host_android.c holds weak no-ops of the four entry points (the Mac harness
 * links no sensor API). */
#include <android/log.h>
#include <android/looper.h>
#include <android/sensor.h>
#include <math.h>
#include <pthread.h>
#include <time.h>

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "VibeOS", __VA_ARGS__)

#define SHAKE_PERIOD_US 60000        /* ~16 Hz, what SENSOR_DELAY_UI gave */
#define SHAKE_BATCH_US 400000        /* a hint; other clients can override it */
#define SHAKE_DRAIN_MS 200
#define SHAKE_MAX_SPIKES 16
#define LOOPER_ID_SHAKE 7

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cond = PTHREAD_COND_INITIALIZER;
static pthread_t g_thread;
static int g_started, g_stop, g_ready;
static ASensorEventQueue *g_queue;
static const ASensor *g_sensor;
static ASensorManager *g_sm;
static int g_on, g_enabled, g_paused;
static double g_g = 2.2;
static int g_count = 3, g_window_ms = 800, g_cooldown_ms = 3000;
static long long g_spikes[SHAKE_MAX_SPIKES];
static int g_nspikes;
static long long g_last_ms;
static void (*g_fire)(double g);

/* Enable or disable the sensor to match on && !paused. g_mu held. */
static void apply_held(void) {
    int want = g_on && !g_paused && g_queue && g_sensor;
    if (want == g_enabled) return;
    pthread_cond_signal(&g_cond);
    if (want) {
        int batch = ASensor_getFifoMaxEventCount(g_sensor) > 0 ? SHAKE_BATCH_US : 0;
        if (ASensorEventQueue_registerSensor(g_queue, g_sensor, SHAKE_PERIOD_US, batch) < 0) {
            LOGI("shake: registerSensor failed");
            return;
        }
        g_nspikes = 0;
    } else {
        ASensorEventQueue_disableSensor(g_queue, g_sensor);
    }
    g_enabled = want;
}

/* Drain thread, g_mu held: run the detector over what is queued. Returns
 * the g of a shake, 0 for none. */
static double drain_held(void) {
    ASensorEvent ev[16];
    ssize_t n;
    double fired = 0;
    while (g_queue && (n = ASensorEventQueue_getEvents(g_queue, ev, 16)) > 0) {
        for (ssize_t i = 0; i < n; i++) {
            if (ev[i].type != ASENSOR_TYPE_ACCELEROMETER) continue;
            const float *v = ev[i].acceleration.v;
            double g = sqrt((double)v[0] * v[0] + (double)v[1] * v[1] + (double)v[2] * v[2]) / 9.81;
            if (g < g_g) continue;
            long long t = ev[i].timestamp / 1000000;
            int keep = 0;
            for (int k = 0; k < g_nspikes; k++)
                if (t - g_spikes[k] <= g_window_ms) g_spikes[keep++] = g_spikes[k];
            g_nspikes = keep;
            if (g_nspikes < SHAKE_MAX_SPIKES) g_spikes[g_nspikes++] = t;
            if (g_nspikes >= g_count && t - g_last_ms > g_cooldown_ms) {
                g_last_ms = t;
                g_nspikes = 0;
                fired = g;
            }
        }
    }
    return fired;
}

/* The queue is made and destroyed on this thread, against a looper nothing
 * polls (the NDK wants one). It sleeps while the sensor is off. */
static void *drain_main(void *arg) {
    (void)arg;
    pthread_setname_np(pthread_self(), "berrry.shake");
    ALooper *looper = ALooper_prepare(ALOOPER_PREPARE_ALLOW_NON_CALLBACKS);
    pthread_mutex_lock(&g_mu);
    g_sm = ASensorManager_getInstanceForPackage("com.vibe.os");
    g_sensor = g_sm ? ASensorManager_getDefaultSensor(g_sm, ASENSOR_TYPE_ACCELEROMETER) : NULL;
    if (looper && g_sensor)
        g_queue = ASensorManager_createEventQueue(g_sm, looper, LOOPER_ID_SHAKE, NULL, NULL);
    g_enabled = 0;
    apply_held();
    g_ready = 1;
    pthread_cond_broadcast(&g_cond);
    while (!g_stop && g_queue) {
        if (!g_enabled) {
            pthread_cond_wait(&g_cond, &g_mu);
            continue;
        }
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        ts.tv_nsec += SHAKE_DRAIN_MS * 1000000L;
        if (ts.tv_nsec >= 1000000000L) { ts.tv_sec++; ts.tv_nsec -= 1000000000L; }
        pthread_cond_timedwait(&g_cond, &g_mu, &ts);
        if (g_stop) break;
        double fired = drain_held();
        void (*fire)(double) = g_fire;
        if (fired > 0 && fire) {
            pthread_mutex_unlock(&g_mu);
            fire(fired);
            pthread_mutex_lock(&g_mu);
        }
    }
    if (g_queue) {
        if (g_enabled) ASensorEventQueue_disableSensor(g_queue, g_sensor);
        ASensorManager_destroyEventQueue(g_sm, g_queue);
    }
    g_queue = NULL;
    g_enabled = 0;
    pthread_mutex_unlock(&g_mu);
    return NULL;
}

/* Glue thread, at startup. `fire` is called on the drain thread for each
 * shake. 1 = an accelerometer. */
int shake_android_attach(void (*fire)(double g)) {
    pthread_mutex_lock(&g_mu);
    g_fire = fire;
    if (!g_started) {
        g_stop = g_ready = 0;
        if (pthread_create(&g_thread, NULL, drain_main, NULL) == 0) {
            g_started = 1;
            while (!g_ready) pthread_cond_wait(&g_cond, &g_mu);
        }
    }
    int ok = g_queue != NULL;
    pthread_mutex_unlock(&g_mu);
    return ok;
}

/* Glue thread, at shutdown (exit or .so swap): the thread runs code in this
 * .so, so it is joined before the .so goes (at most one drain, ~SHAKE_DRAIN_MS). */
void shake_android_detach(void) {
    pthread_mutex_lock(&g_mu);
    int started = g_started;
    g_stop = 1;
    g_fire = NULL;
    pthread_cond_broadcast(&g_cond);
    pthread_mutex_unlock(&g_mu);
    if (started) pthread_join(g_thread, NULL);
    pthread_mutex_lock(&g_mu);
    g_started = 0;
    pthread_mutex_unlock(&g_mu);
}

/* JS thread (env.motion.shake). 1 = an accelerometer is there. */
int shake_android_config(int on, double g, int count, int window_ms, int cooldown_ms) {
    pthread_mutex_lock(&g_mu);
    g_on = on;
    if (on) {
        g_g = g > 0 ? g : 2.2;
        g_count = count > 0 ? count : 3;
        if (g_count > SHAKE_MAX_SPIKES) g_count = SHAKE_MAX_SPIKES;
        g_window_ms = window_ms > 0 ? window_ms : 800;
        g_cooldown_ms = cooldown_ms >= 0 ? cooldown_ms : 3000;
    }
    apply_held();
    int ok = g_queue != NULL;
    pthread_mutex_unlock(&g_mu);
    return ok;
}

/* Glue thread: off while the app is in the background. */
void shake_android_pause(int paused) {
    pthread_mutex_lock(&g_mu);
    g_paused = paused;
    apply_held();
    pthread_mutex_unlock(&g_mu);
}
