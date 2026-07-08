package com.vibe.os;

import android.app.KeyguardManager;
import android.app.NativeActivity;
import android.app.role.RoleManager;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Telephony;
import android.text.Editable;
import android.text.InputType;
import android.text.SpannableStringBuilder;
import android.util.Log;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;
import android.widget.FrameLayout;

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
    private boolean hardwareBridgeEnabled = true;
    private boolean consumeHardwareKeys = true;

    /* Native callbacks implemented in jni_bridge.c via RegisterNatives. */
    public static native void nativeOnImeCommit(String text);
    public static native void nativeOnImeBackspace(int count);
    public static native void nativeOnImeKey(int keycode);
    public static native void nativeOnHardwareKey(int keycode, int scancode, int action, int metaState);
    public static native void nativeOnNewIntent();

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
            Log.i(TAG, "hardware key consumed: keycode="
                + event.getKeyCode() + " scancode=" + event.getScanCode()
                + " meta=0x" + Integer.toHexString(event.getMetaState()));
            if (consumeHardwareKeys) return true;
        }
        return super.dispatchKeyEvent(event);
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
     * launchMode=singleTask delivers re-launches (e.g. an alarm PendingIntent
     * firing while we're alive) here, not onCreate. NativeActivity's glue keeps
     * returning the original intent unless we setIntent(), so update it and
     * signal native to re-read the extras (navigate / alarm).
     */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && intent.hasExtra("alarm")) enterAlarmMode();
        nativeOnNewIntent();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        /* A cold-start launch from an alarm PendingIntent must show over the
         * keyguard and wake the screen, or the ring only appears once the user
         * unlocks. Detect the alarm extra before native reads it. */
        if (getIntent() != null && getIntent().hasExtra("alarm")) enterAlarmMode();

        /* Attach a hidden view on top of NativeActivity's surface so the IME
         * can target an InputConnection. Do this even when Android reports a
         * keyboard: touch/pen controllers can advertise KEYBOARD sources, and
         * the view is not focusable until showSoftInput() is explicitly called. */
        imeView = new InputView(this);
        imeView.setFocusable(false);
        imeView.setFocusableInTouchMode(false);
        ViewGroup root = (ViewGroup) getWindow().getDecorView();
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(1, 1);
        root.addView(imeView, lp);

        Log.i(TAG, "VibeNativeActivity ready, IME view attached; keyboard="
            + getResources().getConfiguration().keyboard);
    }

    @Override
    protected void onPause() {
        hideSoftInput();
        WebViewBridge.hide();
        super.onPause();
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

    private static final int REQ_DEFAULT_SMS = 4242;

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
                    Log.i(TAG, "hideSoftInput");
                }
            }
        });
    }

    /** Invisible focusable view that owns the IME InputConnection. */
    private static class InputView extends View {
        private String inputMode = "text";

        InputView(Context ctx) { super(ctx); }

        void setInputMode(String mode) {
            inputMode = (mode != null && mode.equals("number")) ? "number" : "text";
        }

        String getInputMode() { return inputMode; }

        @Override
        public boolean onCheckIsTextEditor() { return true; }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo outAttrs) {
            if ("number".equals(inputMode)) {
                outAttrs.inputType = InputType.TYPE_CLASS_NUMBER
                    | InputType.TYPE_NUMBER_FLAG_DECIMAL
                    | InputType.TYPE_NUMBER_FLAG_SIGNED;
            } else {
                outAttrs.inputType = InputType.TYPE_CLASS_TEXT
                    | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
                    | InputType.TYPE_TEXT_FLAG_IME_MULTI_LINE;
            }
            outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI
                | EditorInfo.IME_FLAG_NO_FULLSCREEN
                | EditorInfo.IME_ACTION_DONE;
            return new VibeInputConnection(this, true);
        }
    }

    /**
     * BaseInputConnection that forwards IME events to native.
     *
     * commitText → nativeOnImeCommit (text is delivered as-is; native treats it
     * like typed characters and appends to env.input.text).
     *
     * deleteSurroundingText → nativeOnImeBackspace (count of chars to delete).
     *
     * sendKeyEvent → key down events bypass the InputConnection text pipeline
     * (Enter, function keys) and are forwarded as raw keycodes.
     */
    private static class VibeInputConnection extends BaseInputConnection {
        private final SpannableStringBuilder editable = new SpannableStringBuilder();

        VibeInputConnection(View targetView, boolean fullEditor) {
            super(targetView, fullEditor);
        }

        @Override
        public Editable getEditable() { return editable; }

        @Override
        public boolean commitText(CharSequence text, int newCursorPosition) {
            editable.clear();
            if (text != null && text.length() > 0) {
                nativeOnImeCommit(text.toString());
            }
            return true;
        }

        @Override
        public boolean setComposingText(CharSequence text, int newCursorPosition) {
            editable.clear();
            if (text != null) editable.append(text);
            return true;
        }

        @Override
        public boolean finishComposingText() {
            editable.clear();
            return true;
        }

        @Override
        public boolean deleteSurroundingText(int beforeLength, int afterLength) {
            if (beforeLength > 0) {
                nativeOnImeBackspace(beforeLength);
            }
            editable.clear();
            return true;
        }

        @Override
        public boolean deleteSurroundingTextInCodePoints(int beforeLength, int afterLength) {
            return deleteSurroundingText(beforeLength, afterLength);
        }

        @Override
        public boolean performEditorAction(int editorAction) {
            nativeOnImeKey(KeyEvent.KEYCODE_ENTER);
            return true;
        }

        @Override
        public boolean sendKeyEvent(KeyEvent event) {
            if (event.getAction() == KeyEvent.ACTION_DOWN) {
                int kc = event.getKeyCode();
                if (kc == KeyEvent.KEYCODE_DEL) {
                    nativeOnImeBackspace(1);
                } else {
                    int unicode = event.getUnicodeChar();
                    if (unicode > 0 && !Character.isISOControl(unicode)) {
                        nativeOnImeCommit(new String(Character.toChars(unicode)));
                    } else {
                        nativeOnImeKey(kc);
                    }
                }
            }
            return true;
        }
    }
}
