/* engine/berrry_host.h -- the host contract of the Berrry widget engine.
 *
 * The engine (the engine/ sources) is mechanism that every host shares: QuickJS
 * bindings for ctx/env, the RGBA32 raster, fonts, images, the VT parser, module
 * loading, JSON state and input dispatch. A host is what is specific to one
 * device: how pixels reach the panel, where input comes from, how a shell is
 * spawned, how http is fetched, and what the device can do. It fills one
 * BerrryHost table and hands it to berrry_engine_set_host() before
 * initialize_runner(). Every hook is optional; NULL means "this host has no
 * such thing" and the engine's documented default applies.
 *
 * Hosts today:
 *   hosts/kindle/kindle.c   Kindle (fb0 + eips/EPDC, evdev, forkpty, curl,
 *                           inotify) and the macOS host-smoke build of it
 *   hosts/ios/Runtime.m       iOS (UIKit view, UIKeyInput, ios_system shells,
 *                           NSURLSession, ObjC services)
 *   hosts/android/jni/host_android.c  Android (ANativeWindow + GLES layer worker,
 *                           NativeActivity input + IME, env.jni, WebView,
 *                           forkpty, the Java HTTP bridge, inotify, loader
 *                           .so swap); built with make ndk ENGINE=quickjs
 *
 * Contract details and the layer picture: docs/architecture.md. */
#ifndef BERRRY_HOST_H
#define BERRRY_HOST_H

#include <stddef.h>
#include <stdint.h>
#include "quickjs.h"
#include "layers/layer_engine.h"   /* LayerSceneItem, LAYER_CADENCE_* */

struct Runner;
struct BerrryTerminal;

/* One terminal.run request (engine/bcp.c, docs/control-protocol.md): a shell
 * command run as the app, no PTY. The strings belong to the engine and live
 * until run_command returns. */
typedef struct BerrryRunRequest {
    const char *command;        /* passed to the host's shell as `-c command` */
    const char *cwd;            /* NULL: the host's home; relative: under it */
    const char *stdin_data;     /* NULL: stdin is empty (EOF at once) */
    size_t stdin_len;
    int timeout_ms;             /* then SIGTERM to the process group, SIGKILL 2 s later */
    size_t max_bytes;           /* stdout + stderr kept; the rest is read and dropped */
    const volatile int *cancel; /* nonzero: the engine is stopping, kill now */
} BerrryRunRequest;

/* What run_command fills. out/err are malloc'd (the engine frees them). */
typedef struct BerrryRunResult {
    int exited;                 /* 1: exit_code is valid */
    int exit_code;
    int signal;                 /* >0: killed by this signal */
    int timed_out;
    int truncated;              /* more than max_bytes arrived */
    char *out, *err;
    size_t out_len, err_len;
    char error[256];            /* run_command returned <0: why (spawn failed, bad cwd) */
} BerrryRunResult;

/* One finger on the panel, in raster px: where it is and where it went down.
 * id stays the same from down to up. */
typedef struct BerrryTouch { int id, x, y, x0, y0; } BerrryTouch;

typedef struct BerrryHost {
    /* Identity: env.system.platform ("kindle", "ios"). NULL -> "unknown". */
    const char *name;

    /* ---- display ---------------------------------------------------- */
    /* Attach a real display. Called by the engine after it has zeroed the
     * Runner. Return >0 when the host set r->width/height to the panel's size
     * (Kindle also maps fb0 into r->fb_map and fills map_len/stride/bpp/
     * xoffset/yoffset), 0 to use fallback_w x fallback_h, <0 on failure.
     * Either way the engine then allocates the RGBA32 raster r->base
     * (width x height x 4, white) and its shadow; the host never owns it. */
    int (*display_open)(struct Runner *r, int fallback_w, int fallback_h);
    /* Release what display_open attached. The engine then frees its own
     * buffers (raster, shadow) and fonts. */
    void (*display_close)(struct Runner *r);
    /* A frame has been rendered into r->base and persisted: push it to the
     * panel. The engine's dirty tracking (dirty tiles + shadow diff:
     * diff_shadow, dirty_regions, sync_shadow, clear_dirty, mark_dirty_all)
     * yields the damaged rects; sync_shadow converts them to 8-bit gray into
     * r->fb_map when the host mapped one. NULL: the host reads r->base
     * itself (iOS wraps the buffer in an RGBX CGImage on its own schedule). */
    void (*present)(struct Runner *r);
    /* The panel shows color. 0 (default): ctx colors are reduced to gray when
     * set and images draw as luma, so every raster pixel has r==g==b and a
     * gray panel gets exactly what the 8-bit raster produced (Kindle). 1:
     * setColor/clear keep their RGB and undithered env.image draws in color
     * (iOS). Either way the raster is RGBA32. */
    int raster_color;
    /* Bracket every render_frame(). iOS clears its pending-render flag,
     * refreshes battery/keyboard info and schedules the next tick here. */
    void (*frame_begin)(struct Runner *r);
    void (*frame_end)(struct Runner *r);

    /* ---- system info + capabilities --------------------------------- */
    /* env.system.battery at env creation: 0-100, or <0 for unknown (null).
     * NULL hook -> unknown. */
    int (*battery_percent)(void);
    /* Called once per env build after the engine has filled env.system and
     * env.capabilities with host-neutral defaults (every device capability
     * false, overlayKeyboard true). The host flips what it actually has:
     * kindle/ios identity, framebuffer, eink, network, pty, terminal. */
    void (*describe)(JSContext *ctx, struct Runner *r, JSValue system, JSValue caps);
    /* Last step of make_env(): attach host services to env (iOS: env.native
     * and friends). */
    void (*install_env)(JSContext *ctx, JSValue env);
    /* env.layers: the retained-layer API Android has (engine/layers/, the
     * same C). 0 leaves env.layers undefined so widgets draw their static
     * fallback. Sets env.capabilities.layers. */
    int env_layers;
    /* LAYER_CADENCE_INK (e-ink: every to()/settle lands in one frame, a drag
     * leaves the page in place until release, C-made frames are throttled),
     * LAYER_CADENCE_VSYNC (animations interpolate at the display rate), or 0
     * = AUTO (INK only on a 600x800 panel). BERRRY_LAYER_CADENCE=ink|vsync
     * overrides it for A/B runs. */
    int layer_cadence;
    /* Draw the layer scene with the host's own compositor (iOS: one CALayer
     * per layer, contents from the layer's pixels, uploaded only when
     * (texture_serial, texture_version) changes). items are back to front;
     * base (r->base) is then layer-free and the host shows it underneath.
     * Return 1 when shown, 0 to have the engine blend in software this frame.
     * Called with (NULL, 0) to take every layer down (the scene emptied, or
     * the engine went back to software for a frame it cannot express). NULL:
     * the software compositor blends into base (Kindle). */
    int (*layers_present)(struct Runner *r, const LayerSceneItem *items, int count);
    /* 1 while the host composites straight from the LayerEngine on its own
     * thread (Android: the GLES worker in layer_gpu.c animates, hit-tests and
     * presents the retained layers itself). The engine then only brackets the
     * JS frame: no restore_base, no capture/composite, no scene extraction,
     * and berrry_layers_frame() is a no-op; the host's present() hands base
     * to its compositor. Re-read every frame, so the host can drop back to
     * software (return 0) at any time. NULL -> 0. */
    int (*layers_native)(struct Runner *r);
    /* 1: the host posts every two-finger pinch sample to the engine from its
     * input thread (berrry_layers_pinch) and steps the layer engine on a
     * frame clock off the JS thread, so env.layers.track (the native view
     * tracker) can move a declared layer group while JS is busy. VSYNC only.
     * Sets env.capabilities.viewTrack. 0: track() declines and widgets keep
     * moving layers from their pinch events (iOS, Kindle, the Mac). */
    int layers_view_track;
    /* App shader layers (env.layers.gl) execute on this host: its own GL
     * backend came up (iOS: hosts/ios/LayerGL.m, an ES3 context on a GL thread
     * running engine/layers/gles/). Sets env.capabilities.appGl and
     * env.layers.stats().gpu. NULL -> 0 (Android answers stats().gpu from its
     * GLES worker, layer_engine_gpu_ready, and leaves capabilities unset). */
    int (*app_gl_ready)(struct Runner *r);
    /* The JS thread committed an env.layers.gl batch or switched repeat:
     * wake the host's GL thread. Called under the env.layers lock; must not
     * block. NULL: the host polls (Android's worker drains at vsync). */
    void (*app_gl_kick)(struct Runner *r);
    /* The newest finished frame of app GL surface `surface` while it still
     * belongs to texture `serial`, stretched to w x h as engine pixels
     * (0xAABBGGRR, top row first). 1 if written. A page swipe bakes it into
     * the outgoing snapshot, so a shader page does not leave a hole as it
     * slides out. NULL: GL surfaces are left out of the snapshot. */
    int (*app_gl_read)(int surface, uint32_t serial, uint32_t *dst, int w, int h);
    /* Run fn(arg) on the host's GL thread, with its GL context current (the
     * same thread as its layer compositor, or one of its own). Queue and
     * return at once; never run fn inline from the caller. The wine guest's
     * GPU stream executor (engine/wine/gps/) drains through it, from a guest
     * thread that may be the JS thread, so it must not need the JS thread to
     * make progress. fn may leave any GL state behind except a bound
     * framebuffer/program/VAO (it calls gps_gles_unbind). NULL -> no GPU
     * executor: gpu_stream_kick answers 0 and the guest keeps its software
     * paths (Glide then has none). */
    void (*gl_worker_post)(void (*fn)(void *arg), void *arg);
    /* Native PCM output: one 44.1 kHz mono PCM16 stream fed from a C thread
     * (the wine guest's mixer, engine/wine/wine_audio.c), never from JS.
     * pcm_open starts it (1 = playing; it may block on the audio server).
     * pcm_write copies up to n frames into the host's ring and returns how
     * many it took. pcm_status: the frame being heard now (*heard, counted
     * from open, silence included, moving smoothly) and how far ahead of it
     * the device has already pulled (*lead, frames): 1 while playing, 0 once
     * it stopped or failed. The host's audio callback must only read the ring
     * (no locks shared with the writer). All four are called from one thread
     * at a time. NULL: no output; the mixer runs on the wall clock (Kindle,
     * the host runner). */
    int (*pcm_open)(void);
    int (*pcm_write)(const int16_t *pcm, int n);
    int (*pcm_status)(uint64_t *heard, uint32_t *lead);
    void (*pcm_close)(void);
    /* Called first on the thread that feeds pcm_write (the mixer): raise its
     * priority the platform's way (an audio thread). NULL: left as is. */
    void (*pcm_thread_begin)(void);
    /* env.fs writes into the module root's data/ dir go to r->data_root
     * instead (iOS: the app bundle is read-only). */
    int data_root_for_writes;
    /* Resolve an env.fs / fileExists / image path (for_write: env.fs.write,
     * writeBytes, unlink) to a malloc'd host path, or NULL to refuse it. When
     * set, its answer is final: the engine's mapping of Android-style
     * /sdcard/berry-os/vibe paths onto the module root is skipped. Android:
     * an absolute path as-is, a relative one under VIBE_ROOT/data/, which is
     * Android's historical rule. NULL -> that engine mapping (Kindle, iOS). */
    char *(*fs_resolve)(const char *arg, int for_write);
    /* For the engine mapping (fs_resolve NULL): where an Android-style
     * /sdcard/berry-os/<rest> outside vibe/ lands (Kindle: "/mnt/us"), and a
     * host-native absolute data dir that env.fs writes also accept as the
     * data dir (Kindle: "/mnt/us/extensions/berrry-os/data"). NULL -> such
     * paths are used as-is / refused for writes. */
    const char *fs_user_root;
    const char *fs_data_alias;

    /* ---- keyboard ----------------------------------------------------- */
    /* Height in px of a native on-screen keyboard, or <0 when the host has
     * none and the engine should draw its overlay keyboard. NULL -> -1. */
    int (*keyboard_inset)(void);
    /* Native keyboard show/hide request, made once per frame instead of
     * drawing the overlay when keyboard_inset() >= 0. */
    void (*keyboard_request)(int visible, const char *mode);

    /* ---- system bars -------------------------------------------------- */
    /* The screen under the status bar is light (1) or dark (0), so the host
     * can pick the bar's icon color. The engine calls it after a frame, only
     * when the answer changed (lib/_runtime.js statusBar()). NULL -> none. */
    void (*status_bar)(int light);
    /* The screen background, ABGR (THEME.bg drawn through the paper palette:
     * paper #F5F0E6 on an LCD, white on e-ink), so the host can paint what
     * shows before the first frame or around the canvas (window background,
     * a web view before its page) in it. After a frame, only on change; the
     * layer engine's clear colour follows the same value without a hook.
     * NULL -> none. */
    void (*background)(uint32_t abgr);

    /* ---- touch -------------------------------------------------------- */
    /* Tune the numbers of the gesture kernel (lib/_runtime.js touch()) for
     * this input device. cfg already holds the engine's e-ink defaults
     * (panel px: dragStart, dragStep, tapSlop, keySlop, swipeMin, flingMs,
     * holdMs, holdOnMove); overwrite what differs. Called at load and after
     * a resize. The rules stay in the kernel. NULL -> the defaults. */
    void (*gestures)(struct Runner *r, JSContext *ctx, JSValue cfg);
    /* env.touches(): every finger down now (at most max), for controls held
     * by several fingers at once (a game pad: steer with one, fire with the
     * other). Called on the JS thread; the host keeps the snapshot. A call
     * also tells the host a widget is reading fingers: while one does (the
     * last call under a second ago) the host lets a second finger stay a
     * finger instead of starting a pinch. NULL -> env.touches is undefined
     * and widgets read the one finger through fingerDown(). */
    int (*touches)(BerrryTouch *out, int max);

    /* ---- network ------------------------------------------------------ */
    /* env.http(url, [opts], cb). The host owns the request and calls cb with
     * {status, body, json, error} later. NULL -> env.http is a no-op. */
    JSValue (*http)(JSContext *ctx, int argc, JSValueConst *argv);

    /* A vibe-data network query was queued (engine/bridge_net.c): wake the
     * JS thread so its next tick drains it. Called from a bridge connection
     * thread; must not block or run JS. NULL: the host ticks often enough
     * anyway, or polls berrry_bridge_net_wake_fd(). */
    void (*bridge_wake)(void);
    /* A control-protocol method the host answers itself (engine/bcp.c;
     * Android: testbed.render), on the JS thread. Return 0: not this host's
     * (the request goes on to services/claude_bridge); 1: answered, *result
     * holds the result value (ownership passes to the engine); -1: failed,
     * err says why. NULL: every method goes to the bridge service. */
    int (*bcp_method)(JSContext *ctx, const char *method, JSValueConst params,
                      JSValue *result, char *err, size_t err_len);
    /* The control protocol's terminal.run (engine/bcp.c): run req->command
     * with the host's shell and userland environment (Android: $PREFIX/bin/
     * bash, PATH/PREFIX/HOME/LD_LIBRARY_PATH/TMPDIR as the terminal sets
     * them), capture stdout/stderr through pipes, honour timeout_ms and
     * cancel by killing the whole process group, and block until the child
     * is reaped. Called on an engine worker thread (never the JS or main
     * thread), several at once. Return 0 with res filled, <0 with res->error
     * set. engine/posix_run.h is the fork/exec implementation hosts
     * share. NULL: terminal.run does not exist on this host (iOS: no fork). */
    int (*run_command)(const BerrryRunRequest *req, BerrryRunResult *res);

    /* ---- terminals ---------------------------------------------------- */
    /* The engine owns the VT state (struct BerrryTerminal) and reads output
     * from t->master_fd itself (non-blocking read()). The host owns the
     * process behind that fd. */
    /* Start a shell; set t->master_fd (and t->child_pid if any), t->alive.
     * Return 0 on success. The engine has already torn down the old one. */
    int (*term_start)(struct BerrryTerminal *t, const char *shell);
    /* Is the shell behind t still running? May reap it and close the fd. */
    int (*term_alive)(struct BerrryTerminal *t);
    /* Stop the shell (signal + reap). The engine closes master_fd after. */
    void (*term_stop)(struct BerrryTerminal *t);
    /* User input bytes. Return 1 when all of it was accepted. */
    int (*term_write)(struct BerrryTerminal *t, const char *data, size_t len);
    /* A bracketed paste, already framed. NULL -> term_write. */
    int (*term_paste)(struct BerrryTerminal *t, const char *data, size_t len);
    /* A control byte (Ctrl-A..Ctrl-Z). NULL -> term_write of that byte. */
    void (*term_control)(struct BerrryTerminal *t, unsigned char byte);
    /* Emulator replies (DSR, DA). NULL -> term_write. */
    void (*term_reply)(struct BerrryTerminal *t, const char *data, size_t len);
    /* Window size changed (TIOCSWINSZ on a pty). */
    void (*term_resize)(struct BerrryTerminal *t, int cols, int rows);
    /* Optional: run argv (a JSON array of strings) in the terminal's job
     * context. Non-NULL registers env.termExecute. */
    int (*term_execute)(struct BerrryTerminal *t, const char *argv_json);
    /* env.termWrite returns whether the bytes were accepted (iOS) instead of
     * undefined (Kindle). */
    int term_write_returns_status;

    /* ---- state layout + runtime limits ---------------------------------- */
    /* Where the env.state of one widget instance lives: write the file path
     * for (spec, params_json) into out and return 1, or return 0 for the
     * engine's own layout. params_json is the JSON of env.params ("{}" or
     * NULL when there are none). With this hook every instance -- a route
     * and every persistent env.render child -- owns one file, the engine
     * keeps no .children.json / .shared.json sidecars, and env.close()
     * deletes the closed child's file. Android: STATE_DIR/{spec}.json, or
     * STATE_DIR/{spec}/{fnv1a(params)}.json for a parameterized instance,
     * where Android has always kept them. NULL: one slugged file
     * per route plus sidecars (Kindle, iOS). */
    int (*state_file)(const char *spec, const char *params_json, char *out, size_t out_len);
    /* QuickJS heap limit in bytes. 0 -> 16 MB (a Kindle-sized default). */
    size_t js_memory_limit;
    /* Leave env.capabilities undefined. Absent means "the Android reference
     * runtime" (docs/porting.md), which is what the Android host is; describe
     * still runs (env.system is filled) but its caps object is dropped. */
    int omit_capabilities;
    /* QuickJS interrupt poll, from any runtime the engine creates (including
     * the one a hot reload makes): nonzero aborts the running script with an
     * uncatchable error. A host whose JS runs off its main thread uses it to
     * stop a runaway widget on exit (docs/threading.md). NULL: never. */
    int (*js_interrupt)(void);
    /* 1 when the caller is the host's UI/main thread while JS is meant to
     * run elsewhere (the threaded mode every host defaults to). The engine
     * checks it wherever JS starts and from the interrupt poll, so script
     * code on main is caught (berrry_check_off_main). NULL: no check. */
    int (*on_main_thread)(void);
    /* Background keepalive (docs/background-jobs.md). service.jobs calls
     * env.keepalive(foreground, wake, status) when what is running changes
     * and every 30 s while something is: foreground = a media, download or
     * agent job is active, wake = one wants the CPU awake. The host keeps
     * the app (Kindle: the device) running that long. A host that keeps
     * something running in the background reports what in
     * capabilities.bgAgent / bgDownload / bgTimer. NULL: env.keepalive is
     * undefined (Android keeps its own JNI path in lib/_android.js). */
    void (*keepalive)(int foreground, int wake, const char *status);
    /* A CPU-bound engine job that must keep full speed whatever the window
     * state is running (on = 1) or has stopped (on = 0): the wine guest
     * (engine/wine/wine_threads.c, guest start and stop). A host that
     * throttles apps it thinks are idle (macOS App Nap: an occluded window,
     * no audio) opts the app out while on; App Nap had cut NFS II from 53
     * to 4 presents/s ~30 s after its window was covered. Any thread.
     * NULL: nothing to do. */
    void (*cpu_busy)(int on);
    /* Shake detection (env.motion.shake, lib/_shake.js). on = 0 turns it
     * off. Otherwise the host watches its accelerometer and, when `count`
     * readings of at least `g` (|a| / 9.81) land within `window_ms` and
     * `cooldown_ms` has passed since the last shake, emits __bus "shake"
     * ({g}) on the JS thread; JS sees nothing per sample. Off while the app
     * is in the background. Returns 1 when there is a sensor. NULL:
     * env.motion is undefined (lib/_shake.js falls back to env.jni). */
    int (*shake_config)(int on, double g, int count, int window_ms, int cooldown_ms);
    /* A JS exception report: one call for the message, one for the stack
     * when there is one (several lines), no trailing newline. NULL: stderr. A headless runner
     * inside another process sends it to its own command's stderr. */
    void (*report_error)(const char *line);

    /* ---- modes + rescue (engine/boot.h, docs/security-modes.md) --------- */
    /* 1 = Dev mode (code on shared storage, dev/ widgets, verbose logs, LAN
     * bridge, legacy trigger files), 0 = Normal (code in app-private
     * storage, all of that off). The host reads its private mode file once
     * and caches the answer; read it through berrry_host_dev_mode(). NULL ->
     * Dev: a host with no private storage (Kindle, the host runner) has no
     * Normal mode to offer. */
    int (*dev_mode)(void);
    /* An action from the built-in rescue screen (env.rescue.act) or
     * env.system.rescue(): "restart" (leave rescue, boot the code tree),
     * "enter" (open rescue), "choose" / "mode" (arg "normal"|"dev"), "reset"
     * (shipped code), "logs", "storage" (ask the OS for the storage access
     * the Dev home needs; the host reopens the screen when it is answered,
     * with env.rescue.auto "dev" once granted). Runs on the JS thread; anything that replaces
     * the JS context is deferred to the host's next tick. Writes a one-line
     * result into msg; returns 1 on success. NULL -> env.rescue.act answers
     * "not on this host" and env.system.rescue is undefined. */
    int (*rescue_action)(const char *action, const char *arg, char *msg, size_t msg_len);
    /* env.layers.stats().compositor while layers_present draws the scene
     * (bare metal: "voodoo", the 3dfx card in voodoo_layers.zig). NULL ->
     * "host". */
    const char *compositor_name;
} BerrryHost;

/* Install the host table. The pointer must stay valid for the engine's
 * lifetime. Passing NULL restores the empty default (every hook absent). */
void berrry_engine_set_host(const BerrryHost *host);
/* Install a table for the calling thread only (NULL: back to the process
 * table). For a headless runner sharing a process with a live one (the iOS
 * vibe-testbed command): its runner, JS and hooks stay on that one thread.
 * Engine state that is still per process (the retained layer engine, the
 * services table, the network bridge) is not its to use: such a host leaves
 * env_layers 0 and runs no services or bridge. */
void berrry_engine_set_thread_host(const BerrryHost *host);
const BerrryHost *berrry_engine_host(void);

#endif /* BERRRY_HOST_H */
