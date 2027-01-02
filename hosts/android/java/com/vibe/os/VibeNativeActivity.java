package com.vibe.os;

import android.app.DownloadManager;
import android.app.KeyguardManager;
import android.app.NativeActivity;
import android.app.role.RoleManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.database.Cursor;
import android.net.Uri;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Telephony;
import android.telecom.TelecomManager;
import android.text.Editable;
import android.text.InputType;
import android.text.Selection;
import android.text.SpannableStringBuilder;
import android.util.Log;
import java.io.File;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.graphics.Path;
import android.graphics.Rect;
import android.graphics.RectF;
import android.view.Gravity;
import android.view.DisplayCutout;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.OrientationEventListener;
import android.view.RoundedCorner;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityManager;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.CorrectionInfo;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.ExtractedText;
import android.view.inputmethod.ExtractedTextRequest;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.PopupWindow;
import android.widget.TextView;

/**
 * NativeActivity subclass that provides soft keyboard / IME support.
 *
 * Pure NativeActivity has no editable view, so modern IMEs (Gboard etc.)
 * can't deliver text. We add an invisible focusable View whose
 * onCreateInputConnection returns a BaseInputConnection that forwards
 * commitText / deleteSurroundingText / sendKeyEvent into the native
 * input pipeline via JNI.
 *
 * Native code calls showSoftInput()/hideSoftInput() through env.showKeyboard()
 * to control visibility.
 */
public class VibeNativeActivity extends NativeActivity {
    private static final String TAG = "VibeIME";

    private InputView imeView;
    private AccessibilityView a11yView;
    private AccessibilityManager a11yManager;
    private AccessibilityManager.AccessibilityStateChangeListener a11yListener;
    private View keyboardAccessory;
    private PopupWindow keyboardAccessoryPopup;
    private TextView ctrlAccessoryButton;
    private TextView joystickAccessoryButton;
    private int joystickDirection = 0;
    private Runnable joystickRepeat;
    private boolean hardwareBridgeEnabled = true;
    private boolean consumeHardwareKeys = true;
    private OrientationEventListener orientationListener;
    private int deviceOrientationDegrees = 0;
    /* Only the camera reads the orientation (at capture), so the listener
     * runs only while it asks (setOrientationTracking) and the activity is
     * resumed. Always on, it cost the main thread an accelerometer event at
     * the sensor's system-wide rate: ~52 wakeups/s on an idle A142. */
    private boolean orientationWanted, activityResumed;

    /* Native callbacks implemented in hosts/android/jni/jni_bridge_qjs.c (register_ime_natives) via RegisterNatives. */
    public static native void nativeOnImeCommit(String text);
    public static native void nativeOnImeBackspace(int count);
    public static native void nativeOnImeKey(int keycode);
    public static native void nativeOnKeyboardInset(int inset);
    public static native void nativeOnScreenGeometry(int safeLeft, int safeTop,
        int safeRight, int safeBottom, int cutoutLeft, int cutoutTop,
        int cutoutRight, int cutoutBottom, int radiusTopLeft,
        int radiusTopRight, int radiusBottomRight, int radiusBottomLeft);
    public static native void nativeOnHardwareKey(int keycode, int scancode, int action, int metaState);
    public static native void nativeOnNewIntent();
    /* Accessibility: a service came on/off; ACTION_CLICK at (x, y), framebuffer px. */
    public static native void nativeOnAccessibility(boolean on);
    public static native void nativeOnAccessibilityClick(int x, int y);
    /* The answer to requestStorageAccess (host_android_boot.c hab_storage_result). */
    public static native void nativeOnStorageAccess(boolean granted);

    /* ---- storage access for Dev mode (/sdcard/berry-os) --------------------
     * Dev keeps its home on shared storage. API <= 29: the READ/WRITE runtime
     * prompt; API 30+: the per-app All files access screen. Native asks
     * (rescue/chooser "storage" action) and is told the answer. */
    private static final int REQ_STORAGE = 7201;
    private boolean storageViaSettings;   /* a Settings screen is out: answer on resume */
    private boolean storagePromptBlocked; /* "don't ask again": the prompt no longer shows */

    /** Native, any thread. */
    public boolean hasStorageAccess() {
        if (Build.VERSION.SDK_INT >= 30) {
            try { if (android.os.Environment.isExternalStorageManager()) return true; } catch (Throwable t) { }
        }
        return checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE)
            == android.content.pm.PackageManager.PERMISSION_GRANTED;
    }

    /** Native, any thread. */
    public void requestStorageAccess() {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    if (hasStorageAccess()) { reportStorage(); return; }
                    if (Build.VERSION.SDK_INT >= 30) {
                        storageViaSettings = true;
                        try {
                            startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                                                     Uri.parse("package:" + getPackageName())));
                        } catch (Throwable t) {
                            startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
                        }
                        return;
                    }
                    if (storagePromptBlocked) {
                        storageViaSettings = true;
                        startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                                 Uri.parse("package:" + getPackageName())));
                        return;
                    }
                    requestPermissions(new String[] {
                        android.Manifest.permission.READ_EXTERNAL_STORAGE,
                        android.Manifest.permission.WRITE_EXTERNAL_STORAGE }, REQ_STORAGE);
                } catch (Throwable t) {
                    Log.w(TAG, "requestStorageAccess failed", t);
                    storageViaSettings = false;
                    reportStorage();
                }
            }
        });
    }

    private void reportStorage() {
        boolean ok = hasStorageAccess();
        Log.i(TAG, "storage access: " + (ok ? "granted" : "refused"));
        try { nativeOnStorageAccess(ok); } catch (Throwable t) { /* native not registered */ }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == PhotosBridge.REQ_PHOTOS) { PhotosBridge.onPermissionResult(); return; }
        if (requestCode != REQ_STORAGE) return;
        if (!hasStorageAccess()
                && !shouldShowRequestPermissionRationale(android.Manifest.permission.WRITE_EXTERNAL_STORAGE))
            storagePromptBlocked = true;   /* next ask goes to the app's Settings page */
        reportStorage();
    }

    private static boolean shouldNativeOwnKey(KeyEvent event) {
        if (event == null || event.getAction() != KeyEvent.ACTION_DOWN || event.getRepeatCount() != 0) {
            return false;
        }
        int kc = event.getKeyCode();
        return kc != KeyEvent.KEYCODE_VOLUME_UP
            && kc != KeyEvent.KEYCODE_VOLUME_DOWN
            && kc != KeyEvent.KEYCODE_VOLUME_MUTE;
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (hardwareBridgeEnabled && shouldNativeOwnKey(event)) {
            nativeOnHardwareKey(event.getKeyCode(), event.getScanCode(),
                event.getAction(), event.getMetaState());
            if (consumeHardwareKeys) return true;
        }
        return super.dispatchKeyEvent(event);
    }

    /*
     * The Minimal Phone has an always-present physical QWERTY. Connecting the
     * soft IME to imeView starts an input-method session that (a) shows an
     * unwanted on-screen panel and (b) swallows standalone hardware modifier
     * keydowns — notably right-shift, which input.c remaps to Ctrl. The session
     * lingers even after the panel is hidden, so once shown, hardware modifiers
     * stay broken until restart. When a hardware keyboard is available we simply
     * never connect the IME; hardware keys then flow through NativeActivity's
     * native input queue with their true keycodes/scancodes intact.
     *
     * Detection: we enumerate InputDevices and look for a physical (non-virtual)
     * alphabetic keyboard directly. The earlier Configuration probe also required
     * hardKeyboardHidden != HARDKEYBOARDHIDDEN_YES, but the Minimal Phone's
     * always-on builtin aw9523b keyboard reports hardKeyboardHidden == YES (a
     * well-known Android quirk for non-slider builtin keyboards), so that check
     * returned false and the IME got attached anyway — reintroducing the panel
     * and breaking Alt/right-shift combos. Querying InputDevice.getKeyboardType()
     * sidesteps the flaky "hidden" flag entirely.
     */
    private boolean hasHardwareKeyboard() {
        for (int id : InputDevice.getDeviceIds()) {
            InputDevice dev = InputDevice.getDevice(id);
            if (dev == null || dev.isVirtual()) continue;
            if (dev.getKeyboardType() == InputDevice.KEYBOARD_TYPE_ALPHABETIC) {
                return true;
            }
        }
        // Fallback: trust the config's keyboard class even if the "hidden" flag
        // is unreliable. NOKEYS means genuinely no hardware keyboard.
        return getResources().getConfiguration().keyboard == Configuration.KEYBOARD_QWERTY;
    }

    public String inputDebugState() {
        return "bridge=" + (hardwareBridgeEnabled ? 1 : 0)
            + " consume=" + (consumeHardwareKeys ? 1 : 0)
            + " imeAttached=" + (imeView != null ? 1 : 0)
            + " imeFocused=" + (imeView != null && imeView.hasFocus() ? 1 : 0)
            + " keyboard=" + getResources().getConfiguration().keyboard;
    }

    public void setHardwareBridgeEnabled(boolean enabled) {
        hardwareBridgeEnabled = enabled;
        Log.i(TAG, "hardwareBridgeEnabled=" + enabled);
    }

    public void setConsumeHardwareKeys(boolean enabled) {
        consumeHardwareKeys = enabled;
        Log.i(TAG, "consumeHardwareKeys=" + enabled);
    }

    /*
     * glue_guard.h, from the glue thread: this is a second VibeNativeActivity
     * in a process whose engine already runs for another one (e.g. Android
     * 10+ put a HOME intent in the home task). It never gets an engine and
     * stays dormant: it only moves the live instance's task to the front, now
     * and on each later intent. Two things that loop instead (both seen on
     * MP01 with HOME on this activity): finishing it (a finished activity that
     * was the home task's only one makes the system start Home again at once)
     * and forwarding with startActivity (singleTask delivers the forward back
     * to this duplicate's onNewIntent, ~100/s). moveTaskToFront needs
     * REORDER_TASKS (manifest).
     */
    private volatile boolean dormant;
    private static final java.util.ArrayList<java.lang.ref.WeakReference<VibeNativeActivity>> sInstances =
        new java.util.ArrayList<>();

    public void yieldToLiveInstance() {
        runOnUiThread(() -> {
            dormant = true;
            Log.e(TAG, "dormant duplicate activity (glue_guard.h): no engine, moving the live task forward");
            moveLiveTaskToFront();
        });
    }

    private void moveLiveTaskToFront() {
        int task = -1;
        synchronized (sInstances) {
            for (java.lang.ref.WeakReference<VibeNativeActivity> w : sInstances) {
                VibeNativeActivity a = w.get();
                if (a != null && a != this && !a.dormant && !a.isFinishing() && !a.isDestroyed()) task = a.getTaskId();
            }
        }
        if (task < 0) return;
        try {
            android.app.ActivityManager am = (android.app.ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
            if (am != null) am.moveTaskToFront(task, 0);
        } catch (RuntimeException e) {
            Log.e(TAG, "dormant duplicate: moveTaskToFront failed", e);
        }
    }

    /*
     * launchMode=singleTask delivers re-launches (e.g. an alarm PendingIntent
     * firing while we're alive) here, not onCreate. NativeActivity's glue keeps
     * returning the original intent unless we setIntent(), so update it and
     * signal native to re-read the extras (navigate / alarm).
     */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (dormant) { moveLiveTaskToFront(); return; }
        setIntent(intent);
        if (intent != null && (intent.hasExtra("alarm") || intent.hasExtra("call"))) enterAlarmMode();
        takeDialIntent(intent);
        InboxIntake.take(this, intent);   /* a share: navigate=app.openin@full() + copy */
        nativeOnNewIntent();
    }

    /* The e-ink probe of android_panel_is_eink (host_android.c), from Java:
     * the window format is fixed before native code runs. */
    static boolean looksEink() {
        String id = (Build.MANUFACTURER + " " + Build.BRAND + " " + Build.MODEL + " " + Build.DEVICE).toLowerCase(java.util.Locale.US);
        return id.contains("minimal") || id.contains("onyx") || id.contains("boox")
            || new File("/system/app/MiniEink").exists();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        configureFullscreenWindow();
        synchronized (sInstances) { sInstances.add(new java.lang.ref.WeakReference<>(this)); }
        super.onCreate(savedInstanceState);
        configureFullscreenWindow();
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        /* A non-opaque window: pixels the canvas clears (ctx.clearRect) show
         * the media window under it, where CameraOverlay puts the preview.
         * Every other pixel is drawn opaque, so nothing else changes. Not on
         * e-ink, which has no native camera. */
        if (!looksEink()) {
            getWindow().setFormat(android.graphics.PixelFormat.TRANSLUCENT);
            // NativeActivity's taken surface holder resets the format on the
            // first traversal; set it again once the window is attached.
            getWindow().getDecorView().post(() -> getWindow().setFormat(android.graphics.PixelFormat.TRANSLUCENT));
        }

        /* A cold-start launch from an alarm PendingIntent must show over the
         * keyguard and wake the screen, or the ring only appears once the user
         * unlocks. Detect the alarm extra before native reads it. */
        if (getIntent() != null && (getIntent().hasExtra("alarm") || getIntent().hasExtra("call"))) enterAlarmMode();
        takeDialIntent(getIntent());
        /* Before native reads the intent: a share opens app.openin@full. */
        if (savedInstanceState == null) InboxIntake.take(this, getIntent());

        ViewGroup root = (ViewGroup) getWindow().getDecorView();

        /* Attach a hidden editor view so the IME can target an InputConnection —
         * but ONLY when there is no physical keyboard. An editor in the view tree
         * causes an IME to bind to the window, and a bound IME intercepts raw
         * hardware key events BEFORE the native input pipeline (see
         * docs/sym-key-investigation.md): it consumes the standalone right-shift
         * (scancode 54) and re-synthesizes letters as a normalized left-shift
         * (scancode 0, META_SHIFT_LEFT), destroying the right-shift->Ctrl remap
         * and Alt combos. The Minimal Phone always has a hardware QWERTY, so we
         * skip the editor entirely and let raw scancodes reach input.c. */
        if (!hasHardwareKeyboard()) {
            imeView = new InputView(this);
            imeView.setFocusable(false);
            imeView.setFocusableInTouchMode(false);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(1, 1);
            root.addView(imeView, lp);
            keyboardAccessory = createKeyboardAccessory();
            keyboardAccessoryPopup = new PopupWindow(
                keyboardAccessory,
                ViewGroup.LayoutParams.MATCH_PARENT,
                keyboardAccessoryHeight(),
                false);
            keyboardAccessoryPopup.setTouchable(true);
            keyboardAccessoryPopup.setOutsideTouchable(false);
            keyboardAccessoryPopup.setFocusable(false);
            keyboardAccessoryPopup.setClippingEnabled(false);
            keyboardAccessoryPopup.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) keyboardAccessoryPopup.setTouchModal(false); // API 29
        } else {
            Log.i(TAG, "hardware keyboard present: soft IME editor not attached");
        }
        /* The tap targets as accessibility nodes (AccessibilityView). It
         * takes no touches (they go to the native input queue first) and no
         * focus, so the IME and hardware-key paths above are untouched.
         * Native publishes targets only while a service is on: it reads
         * accessibilityActive() at init and hears changes from here. */
        a11yView = new AccessibilityView(this);
        root.addView(a11yView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        a11yManager = (AccessibilityManager) getSystemService(Context.ACCESSIBILITY_SERVICE);
        if (a11yManager != null) {
            a11yListener = new AccessibilityManager.AccessibilityStateChangeListener() {
                @Override public void onAccessibilityStateChanged(boolean enabled) {
                    try {
                        nativeOnAccessibility(enabled);
                    } catch (UnsatisfiedLinkError e) {
                        // native not registered yet: jni_bridge_init reads the state itself
                    }
                }
            };
            a11yManager.addAccessibilityStateChangeListener(a11yListener);
        }
        orientationListener = new OrientationEventListener(this) {
            @Override public void onOrientationChanged(int orientation) {
                if (orientation == ORIENTATION_UNKNOWN) return;
                deviceOrientationDegrees = ((orientation + 45) / 90 * 90) % 360;
            }
        };

        root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                updateScreenGeometry(insets);
                statusBarWithKeyboard(insets);
                updateAccessoryInset();
                return insets;
            }
        });
        root.requestApplyInsets();
        root.getViewTreeObserver().addOnGlobalLayoutListener(
            new ViewTreeObserver.OnGlobalLayoutListener() {
                @Override public void onGlobalLayout() { updateAccessoryInset(); }
            });

        Log.i(TAG, "VibeNativeActivity ready, IME view " + (imeView != null ? "attached" : "absent") + "; keyboard="
            + getResources().getConfiguration().keyboard);
    }

    @Override
    protected void onDestroy() {
        if (a11yManager != null && a11yListener != null)
            a11yManager.removeAccessibilityStateChangeListener(a11yListener);
        synchronized (sInstances) {
            sInstances.removeIf(w -> w.get() == null || w.get() == this);
        }
        super.onDestroy();
    }

    /* Native (jni_bridge_qjs.c a11y_read_state), once at init. */
    public boolean accessibilityActive() {
        return a11yManager != null && a11yManager.isEnabled();
    }

    /* JS thread (host_android.c a11y_publish), when the target list changed. */
    public void setAccessibilityTargets(int fbW, int fbH, byte[] text, int[] rects) {
        AccessibilityView v = a11yView;
        if (v != null) v.publish(fbW, fbH, text, rects);
    }

    @Override
    protected void onPause() {
        /* The overlays are the live instance's: a dormant duplicate leaves them. */
        if (dormant) { super.onPause(); return; }
        hideSoftInput();
        WebViewBridge.hide();
        CameraOverlay.onActivityPause();
        activityResumed = false;
        applyOrientationTracking();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (dormant) return;   /* onNewIntent moves the live task forward */
        configureFullscreenWindow();
        activityResumed = true;
        applyOrientationTracking();
        if (storageViaSettings) { storageViaSettings = false; reportStorage(); }
    }

    /* JS (lib/_camera.js), any thread. */
    public void setOrientationTracking(final boolean on) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                orientationWanted = on;
                applyOrientationTracking();
            }
        });
    }

    private void applyOrientationTracking() {
        if (orientationListener == null) return;
        if (orientationWanted && activityResumed && orientationListener.canDetectOrientation()) {
            orientationListener.enable();
        } else {
            orientationListener.disable();
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) configureFullscreenWindow();
    }

    public int getDeviceOrientationDegrees() {
        return deviceOrientationDegrees;
    }

    private void updateScreenGeometry(WindowInsets insets) {
        if (insets == null) return;

        int safeLeft = 0, safeTop = 0, safeRight = 0, safeBottom = 0;
        int cutoutLeft = 0, cutoutTop = 0, cutoutRight = 0, cutoutBottom = 0;
        // DisplayCutout is API 28; on 8.1 (minSdk 27) there is no cutout to report.
        DisplayCutout cutout = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? insets.getDisplayCutout() : null;
        if (cutout != null) {
            safeLeft = cutout.getSafeInsetLeft();
            safeTop = cutout.getSafeInsetTop();
            safeRight = cutout.getSafeInsetRight();
            safeBottom = cutout.getSafeInsetBottom();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                android.graphics.Insets waterfall = cutout.getWaterfallInsets();
                safeLeft = Math.max(safeLeft, waterfall.left);
                safeTop = Math.max(safeTop, waterfall.top);
                safeRight = Math.max(safeRight, waterfall.right);
                safeBottom = Math.max(safeBottom, waterfall.bottom);
            }
            Rect topBounds = new Rect();
            for (Rect bounds : cutout.getBoundingRects()) {
                if (!bounds.isEmpty() && bounds.top <= safeTop && bounds.bottom > 0) {
                    if (topBounds.isEmpty()) topBounds.set(bounds);
                    else topBounds.union(bounds);
                }
            }
            // Some devices report a conservative top-side bounding rect that
            // does not cover the complete camera path horizontally. Union the
            // real path bounds when available so sparse status chrome cannot
            // sit on the visible punch-hole edge.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                Path path = cutout.getCutoutPath();
                if (path != null && !path.isEmpty()) {
                    RectF pathBoundsF = new RectF();
                    path.computeBounds(pathBoundsF, true);
                    Rect pathBounds = new Rect(
                        (int)Math.floor(pathBoundsF.left),
                        (int)Math.floor(pathBoundsF.top),
                        (int)Math.ceil(pathBoundsF.right),
                        (int)Math.ceil(pathBoundsF.bottom));
                    if (!pathBounds.isEmpty() && pathBounds.top <= safeTop && pathBounds.bottom > 0) {
                        if (topBounds.isEmpty()) topBounds.set(pathBounds);
                        else topBounds.union(pathBounds);
                    }
                }
            }
            if (!topBounds.isEmpty()) {
                cutoutLeft = topBounds.left;
                cutoutTop = topBounds.top;
                cutoutRight = topBounds.right;
                cutoutBottom = topBounds.bottom;
            }
        }

        int topLeft = 0, topRight = 0, bottomRight = 0, bottomLeft = 0;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            RoundedCorner corner = insets.getRoundedCorner(RoundedCorner.POSITION_TOP_LEFT);
            if (corner != null) topLeft = corner.getRadius();
            corner = insets.getRoundedCorner(RoundedCorner.POSITION_TOP_RIGHT);
            if (corner != null) topRight = corner.getRadius();
            corner = insets.getRoundedCorner(RoundedCorner.POSITION_BOTTOM_RIGHT);
            if (corner != null) bottomRight = corner.getRadius();
            corner = insets.getRoundedCorner(RoundedCorner.POSITION_BOTTOM_LEFT);
            if (corner != null) bottomLeft = corner.getRadius();
        }

        nativeOnScreenGeometry(safeLeft, safeTop, safeRight, safeBottom,
            cutoutLeft, cutoutTop, cutoutRight, cutoutBottom,
            topLeft, topRight, bottomRight, bottomLeft);
    }

    private void configureFullscreenWindow() {
        Window window = getWindow();
        if (window == null) return;

        window.setFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN,
            WindowManager.LayoutParams.FLAG_FULLSCREEN);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.layoutInDisplayCutoutMode =
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(lp);
        }

        View decor = window.getDecorView();
        if (decor != null) {
            decor.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_FULLSCREEN
              | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
              | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
              | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
              | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
              | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false);
            if (decor != null) {
                WindowInsetsController controller = decor.getWindowInsetsController();
                if (controller != null) {
                    controller.hide(WindowInsets.Type.statusBars()
                        | WindowInsets.Type.navigationBars());
                    controller.setSystemBarsBehavior(
                        WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                }
            }
        }
    }

    private PowerManager.WakeLock alarmWake;

    /**
     * Make this activity display over the lock screen and wake the display.
     * Called when an alarm PendingIntent delivers us (cold start or onNewIntent).
     * Without this the alarm fires on time but the ring stays queued behind the
     * keyguard until the user unlocks manually.
     */
    private void enterAlarmMode() {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    if (Build.VERSION.SDK_INT >= 27) {
                        setShowWhenLocked(true);
                        setTurnScreenOn(true);
                        KeyguardManager km = (KeyguardManager)
                            getSystemService(Context.KEYGUARD_SERVICE);
                        if (km != null) km.requestDismissKeyguard(VibeNativeActivity.this, null);
                    } else {
                        getWindow().addFlags(
                            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                          | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                          | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD);
                    }
                    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

                    PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                    if (pm != null) {
                        if (alarmWake == null) {
                            alarmWake = pm.newWakeLock(
                                PowerManager.SCREEN_BRIGHT_WAKE_LOCK
                              | PowerManager.ACQUIRE_CAUSES_WAKEUP, "vibe:alarm");
                            alarmWake.setReferenceCounted(false);
                        }
                        if (!alarmWake.isHeld()) alarmWake.acquire(120000); /* 2-min safety cap */
                    }
                    Log.i(TAG, "enterAlarmMode: showing over keyguard, screen woken");
                } catch (Throwable t) {
                    Log.w(TAG, "enterAlarmMode failed", t);
                }
            }
        });
    }

    /**
     * Drop the over-lock / keep-awake state once the ring is dismissed, so the
     * device can re-lock and the screen can sleep. Called from JS via
     * env.jni.call(getActivity(), "exitAlarmMode", "()V", ...).
     */
    public void exitAlarmMode() {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    if (Build.VERSION.SDK_INT >= 27) {
                        setShowWhenLocked(false);
                        setTurnScreenOn(false);
                    } else {
                        getWindow().clearFlags(
                            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                          | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                          | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD);
                    }
                    getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    if (alarmWake != null && alarmWake.isHeld()) alarmWake.release();
                    Log.i(TAG, "exitAlarmMode: keyguard/wakelock cleared");
                } catch (Throwable t) {
                    Log.w(TAG, "exitAlarmMode failed", t);
                }
            }
        });
    }

    /**
     * Called from JS via env.jni.call(getActivity(), "agentRunnerSync",
     * "(ZLjava/lang/String;)V", [wake, status], ...). Starts (or heartbeats)
     * the AgentRunnerService foreground service that keeps a working local
     * Claude/Codex agent alive with the screen off. `wake` = hold a partial
     * wake lock (agent actively working) vs foreground-only (agent waiting/
     * idle). The terminal calls this on its render cadence; the service's own
     * watchdog releases everything if the heartbeats stop.
     */
    public void agentRunnerSync(boolean wake, String status) {
        try {
            Intent i = new Intent(this, AgentRunnerService.class);
            i.setAction(AgentRunnerService.ACTION_SYNC);
            i.putExtra(AgentRunnerService.EXTRA_WAKE, wake);
            if (status != null) i.putExtra(AgentRunnerService.EXTRA_STATUS, status);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i);
            else startService(i);
        } catch (Throwable t) {
            Log.w(TAG, "agentRunnerSync failed", t);
        }
    }

    /**
     * Called from JS via env.jni.call(getActivity(), "agentRunnerStop", "()V",
     * ...). Tears down the keepalive service (no agents alive).
     */
    public void agentRunnerStop() {
        try {
            Intent i = new Intent(this, AgentRunnerService.class);
            i.setAction(AgentRunnerService.ACTION_STOP);
            startService(i);
        } catch (Throwable t) {
            Log.w(TAG, "agentRunnerStop failed", t);
        }
    }


    /* ---- Background downloads (system DownloadManager) ----
     *
     * Called from JS via env.jni.call(getActivity(), "downloadStart",
     * "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)J", [url, destPath, title]).
     * The OS downloads to destPath (must be on external storage, e.g. under
     * /sdcard/berry-os/vibe/data/) with its own notification, so it keeps going
     * with the screen off and after this process dies. Returns the download id,
     * or -1. JS polls downloadQuery(id) -> "status|bytes|total|reason" where
     * status is pending|running|paused|done|failed|gone. */
    public long downloadStart(String url, String destPath, String title) {
        try {
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) return -1;
            File dest = new File(destPath);
            File dir = dest.getParentFile();
            if (dir != null && !dir.exists()) dir.mkdirs();
            if (dest.exists()) dest.delete();
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            req.setDestinationUri(Uri.fromFile(dest));
            req.setTitle(title != null ? title : dest.getName());
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE);
            req.setAllowedOverMetered(true);
            req.setAllowedOverRoaming(true);
            return dm.enqueue(req);
        } catch (Throwable t) {
            Log.w(TAG, "downloadStart failed: " + url, t);
            return -1;
        }
    }

    public String downloadQuery(long id) {
        Cursor c = null;
        try {
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) return "gone|0|0|0";
            c = dm.query(new DownloadManager.Query().setFilterById(id));
            if (c == null || !c.moveToFirst()) return "gone|0|0|0";
            int st = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            long bytes = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
            long total = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
            int reason = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
            String status;
            switch (st) {
                case DownloadManager.STATUS_PENDING: status = "pending"; break;
                case DownloadManager.STATUS_RUNNING: status = "running"; break;
                case DownloadManager.STATUS_PAUSED: status = "paused"; break;
                case DownloadManager.STATUS_SUCCESSFUL: status = "done"; break;
                case DownloadManager.STATUS_FAILED: status = "failed"; break;
                default: status = "pending";
            }
            return status + "|" + bytes + "|" + total + "|" + reason;
        } catch (Throwable t) {
            Log.w(TAG, "downloadQuery failed", t);
            return "gone|0|0|0";
        } finally {
            if (c != null) c.close();
        }
    }

    /* Cancel (and delete the partial file of) a download. Also the way to
     * forget a finished entry, so the manager's list does not grow forever. */
    public void downloadCancel(long id) {
        try {
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm != null) dm.remove(id);
        } catch (Throwable t) {
            Log.w(TAG, "downloadCancel failed", t);
        }
    }

    private static final int REQ_DEFAULT_SMS = 4242;
    private static final int REQ_DEFAULT_DIALER = 4243;

    /* A DIAL / VIEW tel: intent (a tel: link, another app's "call" button).
     * As the default phone app those come to us: open app.phone and hold the
     * number for it to take (takePendingDial). */
    private static volatile String sPendingDial = null;

    private void takeDialIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        Uri data = intent.getData();
        if (!Intent.ACTION_DIAL.equals(action) && !(Intent.ACTION_VIEW.equals(action)
                && data != null && "tel".equals(data.getScheme()))) return;
        sPendingDial = data != null && "tel".equals(data.getScheme()) ? data.getSchemeSpecificPart() : "";
        if (intent.getStringExtra("navigate") == null) intent.putExtra("navigate", "app.phone@full()");
    }

    /** JS (app.phone): the number from the last DIAL intent, once. */
    public static String takePendingDial() {
        String n = sPendingDial;
        sPendingDial = null;
        return n;
    }

    /** JS: does Berrry hold the default-phone-app role (calls show in app.incall)? */
    public boolean isDefaultDialer() {
        try {
            TelecomManager tm = (TelecomManager) getSystemService(Context.TELECOM_SERVICE);
            return tm != null && getPackageName().equals(tm.getDefaultDialerPackage());
        } catch (Throwable t) {
            Log.w(TAG, "isDefaultDialer failed", t);
            return false;
        }
    }

    /** JS: the system "default phone app" prompt. RoleManager on Q+, else
     * TelecomManager's change-default-dialer intent. No-op if already held. */
    public void requestDefaultDialer() {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    if (isDefaultDialer()) return;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        RoleManager rm = (RoleManager) getSystemService(Context.ROLE_SERVICE);
                        if (rm != null && rm.isRoleAvailable(RoleManager.ROLE_DIALER)
                                && !rm.isRoleHeld(RoleManager.ROLE_DIALER)) {
                            startActivityForResult(rm.createRequestRoleIntent(RoleManager.ROLE_DIALER),
                                                   REQ_DEFAULT_DIALER);
                            return;
                        }
                    }
                    Intent i = new Intent(TelecomManager.ACTION_CHANGE_DEFAULT_DIALER);
                    i.putExtra(TelecomManager.EXTRA_CHANGE_DEFAULT_DIALER_PACKAGE_NAME, getPackageName());
                    startActivity(i);
                } catch (Throwable t) {
                    Log.w(TAG, "requestDefaultDialer failed", t);
                }
            }
        });
    }

    /**
     * Called from JS via env.jni.call(getActivity(), "isDefaultSms", "()Z", ...).
     * True when Vibe holds the default-SMS role — the only state in which the
     * system lets us write content://sms (sent rows, mark-read) and routes
     * SMS_DELIVER to our receiver.
     */
    public boolean isDefaultSms() {
        try {
            return getPackageName().equals(Telephony.Sms.getDefaultSmsPackage(this));
        } catch (Throwable t) {
            Log.w(TAG, "isDefaultSms failed", t);
            return false;
        }
    }

    /**
     * Called from JS via env.jni.call(getActivity(), "requestDefaultSms", "()V", ...).
     * Launches the system "default SMS app" chooser. RoleManager on Q+, the
     * legacy ACTION_CHANGE_DEFAULT intent below it. No-op if already default.
     */
    public void requestDefaultSms() {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    if (isDefaultSms()) return;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        RoleManager rm = (RoleManager) getSystemService(Context.ROLE_SERVICE);
                        if (rm != null && rm.isRoleAvailable(RoleManager.ROLE_SMS)
                                && !rm.isRoleHeld(RoleManager.ROLE_SMS)) {
                            startActivityForResult(
                                rm.createRequestRoleIntent(RoleManager.ROLE_SMS),
                                REQ_DEFAULT_SMS);
                            return;
                        }
                    }
                    Intent i = new Intent(Telephony.Sms.Intents.ACTION_CHANGE_DEFAULT);
                    i.putExtra(Telephony.Sms.Intents.EXTRA_PACKAGE_NAME, getPackageName());
                    startActivity(i);
                } catch (Throwable t) {
                    Log.w(TAG, "requestDefaultSms failed", t);
                }
            }
        });
    }

    /**
     * Called from JS via env.jni.call(getActivity(), "setScreenBrightnessLevel",
     * "(F)V", [level], ...). level is 0.0..1.0, or <0 to restore the system
     * default. Window attributes must be changed on Android's UI thread.
     */
    public void setScreenBrightnessLevel(final float level) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    WindowManager.LayoutParams lp = getWindow().getAttributes();
                    lp.screenBrightness = level < 0 ? WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                                                    : Math.max(0.0f, Math.min(1.0f, level));
                    getWindow().setAttributes(lp);
                    if (level >= 0) {
                        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    } else {
                        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    }
                    Log.i(TAG, "setScreenBrightnessLevel=" + lp.screenBrightness);
                } catch (Throwable t) {
                    Log.w(TAG, "setScreenBrightnessLevel failed", t);
                }
            }
        });
    }

    /** Called from native via JNI on the main thread. */
    public void showSoftInput() {
        showSoftInput("text");
    }

    /** Called from native via JNI on the main thread. */
    public void showSoftInput(final String mode) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (imeView == null) return;
                imeView.setInputMode(mode);
                imeView.setFocusable(true);
                imeView.setFocusableInTouchMode(true);
                imeView.requestFocus();
                InputMethodManager imm = (InputMethodManager)
                    getSystemService(Context.INPUT_METHOD_SERVICE);
                if (imm != null) {
                    imm.restartInput(imeView);
                    imm.showSoftInput(imeView, InputMethodManager.SHOW_IMPLICIT);
                    showKeyboardAccessory();
                    imeView.postDelayed(new Runnable() {
                        @Override public void run() { updateAccessoryInset(); }
                    }, 250);
                    Log.i(TAG, "showSoftInput mode=" + imeView.getInputMode());
                }
            }
        });
    }

    /** Called from native via JNI on the main thread. */
    public void hideSoftInput() {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                InputMethodManager imm = (InputMethodManager)
                    getSystemService(Context.INPUT_METHOD_SERVICE);
                if (imm != null && imeView != null) {
                    imm.hideSoftInputFromWindow(imeView.getWindowToken(), 0);
                    imeView.clearFocus();
                    imeView.setFocusable(false);
                    imeView.setFocusableInTouchMode(false);
                    hideKeyboardAccessory();
                    /* Before R the IME clears HIDE_NAVIGATION and the nav bar
                     * stays over the bottom of a full-screen app (the 5X on
                     * 8.1: the map's place card buttons). Hide the bars again. */
                    configureFullscreenWindow();
                    Log.i(TAG, "hideSoftInput");
                }
            }
        });
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private int keyboardAccessoryHeight() {
        return dp(58);
    }

    private View createKeyboardAccessory() {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(6), dp(6), dp(6), dp(6));
        row.setFocusable(false);
        row.setBackgroundColor(darkKeyboard() ? Color.rgb(0x1E, 0x20, 0x25) : Color.rgb(214, 218, 226));

        /* Same keys, order and labels as the iOS bar (hosts/ios/KeyboardInput.m). */
        addAccessoryText(row, "Esc", "\u001b");
        addAccessoryText(row, "Tab", "\t");
        /* Shift-Tab as its own key: the IME has no way to send it, and agent
         * TUIs (Claude Code's mode cycle, reverse completion) need it. */
        addAccessoryText(row, "\u21e4", "\u001b[Z");
        ctrlAccessoryButton = addAccessoryButton(row, "Ctrl", new Runnable() {
            @Override public void run() {
                if (imeView != null) {
                    imeView.toggleCtrlLatch();
                    updateCtrlAccessoryButton();
                }
            }
        });
        joystickAccessoryButton = addAccessoryButton(row, "\u2725", new Runnable() {
            @Override public void run() { }
        });
        configureJoystickButton(joystickAccessoryButton);
        /* Symbols that sit behind Gboard's ?123 pages, in priority order: as
         * many as fit go on the bar (fitSymbolAccessoryButtons). Edit commands
         * live in the \u22ef menu. */
        symbolAccessoryButtons.clear();
        for (String symbol : new String[] {"/", "|", "~", "-", "$", "`", ">", "*", "&", ";", "\\", "\"", "'"}) {
            TextView b = addAccessoryText(row, symbol, symbol);
            b.setMinWidth(dp(36));
            symbolAccessoryButtons.add(b);
        }
        editAccessoryLabels.clear();
        editAccessoryActions.clear();
        addEditCommand("Undo", accessoryKey(KEY_UNDO));
        addEditCommand("Redo", accessoryKey(KEY_REDO));
        addEditCommand("Select All", accessoryKey(KEY_SELECT_ALL));
        addEditCommand("Copy", accessoryKey(KeyEvent.KEYCODE_COPY));
        addEditCommand("Cut", accessoryKey(KeyEvent.KEYCODE_CUT));
        addEditCommand("Paste", new Runnable() {
            @Override public void run() { pasteFromClipboard(); }
        });
        addAccessoryWeightSpacer(row);
        overflowAccessoryButton = addAccessoryButton(row, "\u22ef", new Runnable() {
            @Override public void run() { showEditOverflow(); }
        });
        addAccessoryButton(row, "\u2328\u2304", new Runnable() {
            @Override public void run() { hideSoftInput(); }
        });
        row.addOnLayoutChangeListener(new View.OnLayoutChangeListener() {
            @Override public void onLayoutChange(View v, int l, int t, int r, int b,
                    int ol, int ot, int or, int ob) {
                if (r - l != or - ol) fitSymbolAccessoryButtons((LinearLayout) v);
            }
        });
        if (imeView != null) {
            imeView.setCtrlLatchListener(new Runnable() {
                @Override public void run() { updateCtrlAccessoryButton(); }
            });
        }
        return row;
    }

    /* Private keycodes for edit keys Android has no code for; hosts/android/jni/input.h
     * (VIBE_KEYCODE_*) maps them to key names. */
    private static final int KEY_UNDO = 0x10001;
    private static final int KEY_REDO = 0x10002;
    private static final int KEY_SELECT_ALL = 0x10003;

    private final java.util.List<TextView> symbolAccessoryButtons = new java.util.ArrayList<TextView>();
    private final java.util.List<String> editAccessoryLabels = new java.util.ArrayList<String>();
    private final java.util.List<Runnable> editAccessoryActions = new java.util.ArrayList<Runnable>();
    private TextView overflowAccessoryButton;

    private Runnable accessoryKey(final int keycode) {
        return new Runnable() {
            @Override public void run() {
                nativeOnImeKey(keycode);
                if (imeView != null) imeView.requestFocus();
            }
        };
    }

    private void addEditCommand(String label, Runnable action) {
        editAccessoryLabels.add(label);
        editAccessoryActions.add(action);
    }

    /* Show symbol keys in priority order while they fit beside the fixed keys. */
    private void fitSymbolAccessoryButtons(final LinearLayout row) {
        int left = row.getWidth() - row.getPaddingLeft() - row.getPaddingRight();
        int spec = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED);
        for (int i = 0; i < row.getChildCount(); i++) {
            View child = row.getChildAt(i);
            if (!(child instanceof TextView) || symbolAccessoryButtons.contains(child)) continue;
            left -= accessoryWidth(child, spec);
        }
        boolean room = true, changed = false;
        for (TextView b : symbolAccessoryButtons) {
            int w = accessoryWidth(b, spec);
            room = room && w <= left;  // keep priority order: no gaps
            if (room) left -= w;
            int vis = room ? View.VISIBLE : View.GONE;
            if (b.getVisibility() != vis) { b.setVisibility(vis); changed = true; }
        }
        /* Called from the row's layout listener: a requestLayout during
         * layout can be dropped, leaving ⋯ and ⌨⌄ where the first pass put
         * them, off the right edge. Ask once the pass is over. */
        if (changed) row.post(new Runnable() {
            @Override public void run() { row.requestLayout(); }
        });
    }

    private static int accessoryWidth(View child, int spec) {
        child.measure(spec, spec);
        ViewGroup.MarginLayoutParams lp = (ViewGroup.MarginLayoutParams) child.getLayoutParams();
        return child.getMeasuredWidth() + lp.leftMargin + lp.rightMargin;
    }

    private void showEditOverflow() {
        android.widget.PopupMenu menu = new android.widget.PopupMenu(this, overflowAccessoryButton);
        for (int i = 0; i < editAccessoryLabels.size(); i++) {
            menu.getMenu().add(0, i, i, editAccessoryLabels.get(i));
        }
        menu.setOnMenuItemClickListener(new android.widget.PopupMenu.OnMenuItemClickListener() {
            @Override public boolean onMenuItemClick(android.view.MenuItem item) {
                editAccessoryActions.get(item.getItemId()).run();
                return true;
            }
        });
        menu.show();
    }

    private TextView addAccessoryText(LinearLayout row, String label, final String text) {
        return addAccessoryButton(row, label, new Runnable() {
            @Override public void run() {
                commitAccessoryText(text);
                if (imeView != null) imeView.requestFocus();
            }
        });
    }

    private TextView addAccessoryButton(LinearLayout row, String label, final Runnable action) {
        TextView button = new TextView(this);
        button.setText(label);
        button.setTextSize(18);
        button.setGravity(Gravity.CENTER);
        button.setMinWidth(dp(44));
        button.setMinHeight(dp(46));
        button.setPadding(dp(6), 0, dp(6), 0);
        button.setFocusable(false);
        styleAccessoryButton(button, false);
        button.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { action.run(); }
        });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.MATCH_PARENT);
        lp.leftMargin = dp(3);
        lp.rightMargin = dp(3);
        row.addView(button, lp);
        return button;
    }

    private void addAccessoryWeightSpacer(LinearLayout row) {
        View spacer = new View(this);
        row.addView(spacer, new LinearLayout.LayoutParams(
            0, ViewGroup.LayoutParams.MATCH_PARENT, 1.0f));
    }

    private void configureJoystickButton(final TextView button) {
        if (button == null) return;
        joystickRepeat = new Runnable() {
            @Override public void run() {
                if (joystickDirection != 0) {
                    sendJoystickDirection(joystickDirection);
                    button.postDelayed(this, 120);
                }
            }
        };
        button.setOnTouchListener(new View.OnTouchListener() {
            @Override public boolean onTouch(View v, MotionEvent event) {
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        joystickDirection = 0;
                        styleAccessoryButton(button, true);
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        updateJoystickDirection(button, event);
                        return true;
                    case MotionEvent.ACTION_UP:
                        updateJoystickDirection(button, event);
                        if (joystickDirection != 0) sendJoystickDirection(joystickDirection);
                        stopJoystick(button);
                        return true;
                    case MotionEvent.ACTION_CANCEL:
                        stopJoystick(button);
                        return true;
                    default:
                        return true;
                }
            }
        });
    }

    private void updateJoystickDirection(TextView button, MotionEvent event) {
        float dx = event.getX() - button.getWidth() / 2.0f;
        float dy = event.getY() - button.getHeight() / 2.0f;
        int direction = 0;
        if (Math.max(Math.abs(dx), Math.abs(dy)) > dp(8)) {
            if (Math.abs(dx) > Math.abs(dy)) {
                direction = dx < 0 ? 1 : 2;
            } else {
                direction = dy < 0 ? 3 : 4;
            }
        }
        if (direction != joystickDirection) {
            joystickDirection = direction;
            if (direction != 0) {
                sendJoystickDirection(direction);
                button.removeCallbacks(joystickRepeat);
                button.postDelayed(joystickRepeat, 300);
            }
        }
    }

    private void stopJoystick(TextView button) {
        joystickDirection = 0;
        button.removeCallbacks(joystickRepeat);
        styleAccessoryButton(button, false);
        if (imeView != null) imeView.requestFocus();
    }

    private void sendJoystickDirection(int direction) {
        switch (direction) {
            case 1:
                nativeOnImeCommit("\u001b[D");
                break;
            case 2:
                nativeOnImeCommit("\u001b[C");
                break;
            case 3:
                nativeOnImeCommit("\u001b[A");
                break;
            case 4:
                nativeOnImeCommit("\u001b[B");
                break;
            default:
                break;
        }
    }

    /* The bar sits on the keyboard, so it wears the keyboard's colors: Gboard
     * (and most IMEs) follow the system night mode. A switch recreates the
     * activity (uiMode is not in configChanges), so reading it here is enough.
     * Dark values sampled from Gboard on the A142. */
    private boolean darkKeyboard() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            == Configuration.UI_MODE_NIGHT_YES;
    }

    private void styleAccessoryButton(TextView button, boolean active) {
        boolean dark = darkKeyboard();
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(6));
        if (dark) {
            bg.setColor(active ? Color.rgb(0xDA, 0xE2, 0xF9) : Color.rgb(0x37, 0x39, 0x3E));
            button.setTextColor(active ? Color.rgb(0x1E, 0x20, 0x25) : Color.rgb(0xE3, 0xE3, 0xE8));
        } else {
            bg.setColor(active ? Color.BLACK : Color.WHITE);
            bg.setStroke(dp(1), Color.rgb(190, 194, 202));
            button.setTextColor(active ? Color.WHITE : Color.BLACK);
        }
        button.setBackground(bg);
    }

    private void updateCtrlAccessoryButton() {
        if (ctrlAccessoryButton == null || imeView == null) return;
        boolean latched = imeView.isCtrlLatched();
        ctrlAccessoryButton.setText(latched ? "Ctrl\u2022" : "Ctrl");
        styleAccessoryButton(ctrlAccessoryButton, latched);
    }

    private void commitAccessoryText(String text) {
        if (text == null || text.length() == 0) return;
        if (imeView != null && text.length() == 1) {
            text = imeView.applyCtrlLatch(text);
            updateCtrlAccessoryButton();
        }
        nativeOnImeCommit(text);
    }

    private void pasteFromClipboard() {
        try {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm == null || !cm.hasPrimaryClip()) return;
            ClipData clip = cm.getPrimaryClip();
            if (clip == null || clip.getItemCount() <= 0) return;
            CharSequence text = clip.getItemAt(0).coerceToText(this);
            if (text != null && text.length() > 0) {
                nativeOnImeCommit(text.toString());
            }
            if (imeView != null) imeView.requestFocus();
        } catch (Throwable t) {
            Log.w(TAG, "pasteFromClipboard failed", t);
        }
    }

    private void showKeyboardAccessory() {
        if (keyboardAccessory == null || keyboardAccessoryPopup == null) return;
        updateAccessoryInset();
        keyboardAccessory.setVisibility(View.VISIBLE);
    }

    private void hideKeyboardAccessory() {
        if (keyboardAccessory != null) keyboardAccessory.setVisibility(View.GONE);
        if (keyboardAccessoryPopup != null && keyboardAccessoryPopup.isShowing()) {
            keyboardAccessoryPopup.dismiss();
        }
        nativeOnKeyboardInset(0);
    }

    /* Gboard's window covers the whole screen and paints its own light
     * status-bar color into the top inset (the cutout row) whenever our
     * hidden status bar leaves that row bare: a #F0F0F7 strip over the app
     * while the keyboard is up. Showing the (transparent) status bar while a
     * keyboard is up covers that row the way every other app has it.
     * It reads the bar's real state from the insets every time: the
     * fullscreen re-apply on focus and resume hides the bar behind our back. */
    /* The engine says whether the screen top is light (THEME.bg or the
     * screen's `surface`): dark icons over light paper, white over dark. Any
     * thread; applied on the UI thread and again after a fullscreen re-apply. */
    private volatile boolean statusBarLight;

    /* The screen background (THEME.bg through the paper palette): paper on an
     * LCD, white on e-ink. The window shows it before the first frame and
     * wherever the canvas is not (the IME sliding in, a resize); a web view
     * shows it before its page paints. Starts as the theme's paper. */
    static volatile int screenBackground = 0xFFF5F0E6;

    /** Native (JS thread), on change: ABGR as the raster packs it. */
    public void setScreenBackground(int abgr) {
        final int argb = 0xFF000000 | ((abgr & 0xFF) << 16) | (abgr & 0xFF00) | ((abgr >> 16) & 0xFF);
        if (argb == screenBackground) return;
        screenBackground = argb;
        runOnUiThread(new Runnable() {
            @Override public void run() {
                getWindow().setBackgroundDrawable(new ColorDrawable(argb));
                WebViewBridge.setBackground(argb);
            }
        });
    }

    public void setStatusBarLight(final boolean light) {
        statusBarLight = light;
        runOnUiThread(new Runnable() {
            @Override public void run() { applyStatusBarAppearance(); }
        });
    }

    private void applyStatusBarAppearance() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return;
        WindowInsetsController c = getWindow().getDecorView().getWindowInsetsController();
        if (c == null) return;
        int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS;
        c.setSystemBarsAppearance(statusBarLight ? light : 0, light);
    }

    private void statusBarWithKeyboard(WindowInsets insets) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return;
        boolean keyboardUp = insets.isVisible(WindowInsets.Type.ime());
        if (keyboardUp == insets.isVisible(WindowInsets.Type.statusBars())) return;
        WindowInsetsController c = getWindow().getDecorView().getWindowInsetsController();
        if (c == null) return;
        if (keyboardUp) { applyStatusBarAppearance(); c.show(WindowInsets.Type.statusBars()); }
        else c.hide(WindowInsets.Type.statusBars());
    }

    private void updateAccessoryInset() {
        if (keyboardAccessory == null || keyboardAccessoryPopup == null) return;
        if (keyboardAccessory.getVisibility() != View.VISIBLE) return;
        int bottom = 0;
        boolean known = false;
        View root = getWindow().getDecorView();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsets insets = root.getRootWindowInsets();
            if (insets != null) {
                known = true;
                if (insets.isVisible(WindowInsets.Type.ime())) bottom = insets.getInsets(WindowInsets.Type.ime()).bottom;
            }
        }
        if (!known) {
            Rect visible = new Rect();
            root.getWindowVisibleDisplayFrame(visible);
            bottom = Math.max(0, root.getRootView().getHeight() - visible.bottom);
        }
        /* The bar belongs to the keyboard: while none is up it is off the
         * screen. The user can close the keyboard without us (Gboard's hide
         * key, Back, a swipe), and the bar used to stay behind at the bottom.
         * keyboardAccessory stays VISIBLE ("wanted"), so the insets listener
         * puts the bar back when the keyboard returns. */
        if (bottom <= 0) {
            if (keyboardAccessoryPopup.isShowing()) keyboardAccessoryPopup.dismiss();
            nativeOnKeyboardInset(0);
            return;
        }
        int h = keyboardAccessoryHeight();
        int rootH = Math.max(root.getHeight(), root.getRootView().getHeight());
        int w = Math.max(1, root.getWidth());
        int y = Math.max(0, rootH - bottom - h);
        nativeOnKeyboardInset(bottom + h);
        keyboardAccessoryPopup.setWidth(w);
        keyboardAccessoryPopup.setHeight(h);
        if (keyboardAccessoryPopup.isShowing()) {
            keyboardAccessoryPopup.update(0, y, w, h);
        } else {
            keyboardAccessoryPopup.showAtLocation(root, Gravity.TOP | Gravity.LEFT, 0, y);
        }
    }

    /** Invisible focusable view that owns the IME InputConnection. */
    private static class InputView extends View {
        private String inputMode = "text";
        private boolean ctrlLatched = false;
        private Runnable ctrlLatchListener;

        InputView(Context ctx) { super(ctx); }

        /* "number"; "prose" (natural language: dictation, suggestions,
         * sentence caps); "terminal" (a shell tab: no suggestions, nothing
         * learned, so Gboard is incognito and shows no mic); "agent" (a
         * terminal tab running an agent: no suggestions, dictation on);
         * "text" (anything else: dictation on, no suggestions). */
        void setInputMode(String mode) {
            if ("number".equals(mode) || "prose".equals(mode) || "terminal".equals(mode)
                    || "agent".equals(mode)) {
                inputMode = mode;
            } else {
                inputMode = "text";
            }
        }

        boolean isProse() { return "prose".equals(inputMode); }

        String getInputMode() { return inputMode; }

        void setCtrlLatchListener(Runnable listener) {
            ctrlLatchListener = listener;
        }

        boolean isCtrlLatched() { return ctrlLatched; }

        void toggleCtrlLatch() {
            ctrlLatched = !ctrlLatched;
            notifyCtrlLatchChanged();
        }

        String applyCtrlLatch(String text) {
            if (!ctrlLatched || text == null || text.length() == 0) return text;
            ctrlLatched = false;
            notifyCtrlLatchChanged();
            int control = controlCode(text.charAt(0));
            if (control <= 0) return text;
            if (text.length() == 1) return String.valueOf((char) control);
            return String.valueOf((char) control) + text.substring(1);
        }

        private void notifyCtrlLatchChanged() {
            if (ctrlLatchListener != null) ctrlLatchListener.run();
        }

        private static int controlCode(char c) {
            if (c >= 'a' && c <= 'z') return c - 'a' + 1;
            if (c >= 'A' && c <= 'Z') return c - 'A' + 1;
            switch (c) {
                case '[': return 27;
                case '\\': return 28;
                case ']': return 29;
                case '^': return 30;
                case '_': return 31;
                case '?': return 127;
                default: return 0;
            }
        }

        @Override
        public boolean onCheckIsTextEditor() { return true; }

        /*
         * When the soft keyboard is up this view holds focus and owns an
         * InputConnection, so hardware key events reach the IME input stage
         * BEFORE Activity.dispatchKeyEvent. A soft IME consumes modifier keys
         * and combos (right-shift, Alt+Space) there, so the dispatchKeyEvent
         * hardware bridge never sees them. onKeyPreIme runs ahead of the IME
         * stage: forward hardware keys to native here and consume them so the
         * physical keyboard is owned identically whether or not the soft
         * keyboard is visible. Soft-keyboard text still arrives via commitText.
         */
        @Override
        public boolean onKeyPreIme(int keyCode, KeyEvent event) {
            Context c = getContext();
            if (c instanceof VibeNativeActivity) {
                VibeNativeActivity act = (VibeNativeActivity) c;
                /* Android Back belongs to the visible IME first. Forwarding
                 * it through the hardware bridge consumes it before either
                 * Gboard or the Activity can dismiss the keyboard. Consume
                 * both halves here and perform the normal hide on key-up;
                 * clearFocus then lets the next Back reach widget navigation. */
                if (keyCode == KeyEvent.KEYCODE_BACK) {
                    if (event != null && event.getAction() == KeyEvent.ACTION_UP
                            && !event.isCanceled()) {
                        act.hideSoftInput();
                    }
                    return true;
                }
                if (act.hardwareBridgeEnabled && shouldNativeOwnKey(event)) {
                    nativeOnHardwareKey(event.getKeyCode(), event.getScanCode(),
                        event.getAction(), event.getMetaState());
                    if (act.consumeHardwareKeys) return true;
                }
            }
            return super.onKeyPreIme(keyCode, event);
        }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo outAttrs) {
            int ime = EditorInfo.IME_FLAG_NO_EXTRACT_UI
                | EditorInfo.IME_FLAG_NO_FULLSCREEN
                | EditorInfo.IME_ACTION_DONE;
            if ("number".equals(inputMode)) {
                outAttrs.inputType = InputType.TYPE_CLASS_NUMBER
                    | InputType.TYPE_NUMBER_FLAG_DECIMAL
                    | InputType.TYPE_NUMBER_FLAG_SIGNED;
                ime |= EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING;
            } else if ("prose".equals(inputMode)) {
                /* Natural-language fields (agent prompt, notes, todo). No
                 * VISIBLE_PASSWORD / NO_SUGGESTIONS: Gboard treats those as a
                 * password field and disables voice typing, suggestions and
                 * learning (issue #2). Autocorrect replacements reach the
                 * widget through the line mirror below (backspaces + commit). */
                outAttrs.inputType = InputType.TYPE_CLASS_TEXT
                    | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                    | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
                    | InputType.TYPE_TEXT_FLAG_AUTO_CORRECT;
            } else if ("terminal".equals(inputMode) || "agent".equals(inputMode)) {
                /* Terminal tabs: no suggestions, so commands are never
                 * rewritten, and no VISIBLE_PASSWORD. A plain shell tab also
                 * learns nothing (passwords at ssh/sudo prompts, pasted
                 * tokens); Gboard then goes incognito and hides its mic. A tab
                 * running an agent keeps learning on so dictation works. */
                outAttrs.inputType = InputType.TYPE_CLASS_TEXT
                    | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
                    | InputType.TYPE_TEXT_FLAG_IME_MULTI_LINE;
                if ("terminal".equals(inputMode)) ime |= EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING;
            } else {
                /* General text fields (search, URLs, paths, cells): no
                 * VISIBLE_PASSWORD, so Gboard offers voice typing, but still
                 * no suggestions, so a URL or path is never "corrected". */
                outAttrs.inputType = InputType.TYPE_CLASS_TEXT
                    | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
                    | InputType.TYPE_TEXT_FLAG_IME_MULTI_LINE;
            }
            outAttrs.imeOptions = ime;
            return new VibeInputConnection(this, true);
        }
    }

    /**
     * BaseInputConnection that forwards IME events to native.
     *
     * The hidden Editable mirrors the current terminal input line so IMEs can
     * compose and autocorrect normally. Replacements are translated into PTY
     * operations: backspace the changed suffix, then commit the new suffix.
     *
     * deleteSurroundingText → nativeOnImeBackspace (count of chars to delete).
     *
     * sendKeyEvent → key down events bypass the InputConnection text pipeline
     * (Enter, function keys) and are forwarded as raw keycodes.
     */
    private static class VibeInputConnection extends BaseInputConnection {
        private final SpannableStringBuilder editable = new SpannableStringBuilder();
        private final InputView inputView;
        private String composingText = "";
        private String sentText = "";
        private int composingStart = -1;

        VibeInputConnection(View targetView, boolean fullEditor) {
            super(targetView, fullEditor);
            inputView = (InputView) targetView;
        }

        @Override
        public Editable getEditable() { return editable; }

        @Override
        public boolean commitText(CharSequence text, int newCursorPosition) {
            String s = text == null ? "" : text.toString();
            /* A multi-line (prose) field gets a Return key that commits "\n"
             * instead of an editor action. Deliver it as Enter, the key the
             * widgets already handle (submit a prompt, new line in a note). */
            if (inputView.isProse() && ("\n".equals(s) || "\r".equals(s))) {
                composingText = "";
                composingStart = -1;
                resetLineMirror();
                nativeOnImeKey(KeyEvent.KEYCODE_ENTER);
                return true;
            }
            if (isCompositionTerminatorCommit(s)) appendCommittedText(s);
            else replaceComposition(s);
            composingText = "";
            composingStart = -1;
            resetLineMirrorAfterNewline(s);
            return true;
        }

        @Override
        public boolean setComposingText(CharSequence text, int newCursorPosition) {
            String s = text == null ? "" : text.toString();
            if (composingStart < 0) composingStart = sentText.length();
            replaceComposition(s);
            return true;
        }

        @Override
        public boolean finishComposingText() {
            composingText = "";
            composingStart = -1;
            syncEditable();
            return true;
        }

        @Override
        public boolean deleteSurroundingText(int beforeLength, int afterLength) {
            if (beforeLength > 0) {
                emitBackspaces(beforeLength);
            }
            if (afterLength > 0) {
                /* The hidden editor is always end-cursor; forward deletes are not
                 * meaningful for terminal input, so keep the IME mirror stable. */
            }
            composingText = "";
            composingStart = -1;
            syncEditable();
            return true;
        }

        @Override
        public boolean deleteSurroundingTextInCodePoints(int beforeLength, int afterLength) {
            return deleteSurroundingText(beforeLength, afterLength);
        }

        @Override
        public CharSequence getTextBeforeCursor(int length, int flags) {
            int start = Math.max(0, sentText.length() - Math.max(0, length));
            return sentText.substring(start);
        }

        @Override
        public CharSequence getTextAfterCursor(int length, int flags) {
            return "";
        }

        @Override
        public CharSequence getSelectedText(int flags) {
            return null;
        }

        @Override
        public ExtractedText getExtractedText(ExtractedTextRequest request, int flags) {
            ExtractedText out = new ExtractedText();
            out.text = sentText;
            out.startOffset = 0;
            out.partialStartOffset = -1;
            out.partialEndOffset = -1;
            out.selectionStart = sentText.length();
            out.selectionEnd = sentText.length();
            out.flags = 0;
            return out;
        }

        @Override
        public boolean setSelection(int start, int end) {
            syncEditable();
            return true;
        }

        @Override
        public boolean setComposingRegion(int start, int end) {
            int safeStart = clamp(start, 0, sentText.length());
            int safeEnd = clamp(end, safeStart, sentText.length());
            composingStart = safeStart;
            composingText = sentText.substring(safeStart, safeEnd);
            syncEditable();
            return true;
        }

        @Override
        public boolean commitCorrection(CorrectionInfo correctionInfo) {
            if (correctionInfo == null || correctionInfo.getNewText() == null) return false;
            CharSequence oldSeq = correctionInfo.getOldText();
            String oldText = oldSeq == null ? "" : oldSeq.toString();
            String newText = correctionInfo.getNewText().toString();
            if (oldText.length() == 0) return false;
            int at = sentText.lastIndexOf(oldText);
            if (at < 0) return false;
            String next = sentText.substring(0, at) + newText + sentText.substring(at + oldText.length());
            emitLineTransform(sentText, next);
            sentText = next;
            composingText = "";
            composingStart = -1;
            syncEditable();
            return true;
        }

        @Override
        public boolean performEditorAction(int editorAction) {
            nativeOnImeKey(KeyEvent.KEYCODE_ENTER);
            resetLineMirror();
            return true;
        }

        @Override
        public boolean sendKeyEvent(KeyEvent event) {
            if (event.getAction() == KeyEvent.ACTION_DOWN) {
                int kc = event.getKeyCode();
                if (kc == KeyEvent.KEYCODE_DEL) {
                    emitBackspaces(1);
                } else {
                    int unicode = event.getUnicodeChar();
                    if (unicode > 0 && !Character.isISOControl(unicode)) {
                        composingText = "";
                        composingStart = -1;
                        String s = new String(Character.toChars(unicode));
                        appendCommittedText(s);
                    } else {
                        nativeOnImeKey(kc);
                        if (kc == KeyEvent.KEYCODE_ENTER) resetLineMirror();
                    }
                }
            }
            return true;
        }

        private void appendCommittedText(String text) {
            if (text.length() > 0) {
                nativeOnImeCommit(inputView.applyCtrlLatch(text));
                sentText += text;
            }
            syncEditable();
        }

        private void replaceComposition(String replacement) {
            int start = composingStart >= 0 ? Math.min(composingStart, sentText.length()) : sentText.length();
            String next = sentText.substring(0, start) + replacement;
            emitLineTransform(sentText, next);
            sentText = next;
            composingText = replacement;
            syncEditable();
        }

        private void emitLineTransform(String oldText, String newText) {
            int common = commonPrefix(oldText, newText);
            int backspaces = oldText.length() - common;
            for (int i = 0; i < backspaces; i++) nativeOnImeBackspace(1);
            if (newText.length() > common) {
                nativeOnImeCommit(inputView.applyCtrlLatch(newText.substring(common)));
            }
        }

        private void emitBackspaces(int count) {
            for (int i = 0; i < count; i++) nativeOnImeBackspace(1);
            int remove = Math.min(Math.max(0, count), sentText.length());
            if (remove > 0) sentText = sentText.substring(0, sentText.length() - remove);
            syncEditable();
        }

        private boolean isCompositionTerminatorCommit(String text) {
            if (composingStart < 0 || composingText.length() == 0 || text.length() == 0 || text.length() > 2) {
                return false;
            }
            for (int i = 0; i < text.length(); i++) {
                char c = text.charAt(i);
                if (!Character.isWhitespace(c) && ".,!?;:)]}\"'".indexOf(c) < 0) return false;
            }
            return true;
        }

        private static int clamp(int value, int min, int max) {
            return Math.max(min, Math.min(max, value));
        }

        private static int commonPrefix(String a, String b) {
            int n = Math.min(a.length(), b.length());
            int i = 0;
            while (i < n && a.charAt(i) == b.charAt(i)) i++;
            return i;
        }

        private void syncEditable() {
            editable.clear();
            editable.append(sentText);
            Selection.setSelection(editable, editable.length());
        }

        private void resetLineMirrorAfterNewline(String text) {
            if (text.indexOf('\n') >= 0 || text.indexOf('\r') >= 0) resetLineMirror();
        }

        private void resetLineMirror() {
            sentText = "";
            composingText = "";
            composingStart = -1;
            editable.clear();
        }
    }
}
