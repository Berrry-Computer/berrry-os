package com.vibe.os;

import android.app.NativeActivity;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.os.Bundle;
import android.text.Editable;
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

    /* Native callbacks implemented in jni_bridge.c via RegisterNatives. */
    public static native void nativeOnImeCommit(String text);
    public static native void nativeOnImeBackspace(int count);
    public static native void nativeOnImeKey(int keycode);
    public static native void nativeOnNewIntent();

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
        nativeOnNewIntent();
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        /* If the device has a hardware keyboard (MP QWERTY etc.), skip the
         * IME view entirely. A focused text-editor view causes IMEs to show
         * their candidates/suggestion strip even when no soft keys are drawn,
         * eating ~80px of screen for no benefit. */
        int kb = getResources().getConfiguration().keyboard;
        if (kb != Configuration.KEYBOARD_NOKEYS && kb != Configuration.KEYBOARD_UNDEFINED) {
            Log.i(TAG, "Hardware keyboard present (keyboard=" + kb + "), skipping IME view");
            return;
        }

        /* No hardware keyboard — attach a hidden focusable view on top of
         * NativeActivity's surface so the IME can target it for
         * InputConnection. Focus is granted lazily in showSoftInput(). */
        imeView = new InputView(this);
        ViewGroup root = (ViewGroup) getWindow().getDecorView();
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(1, 1);
        root.addView(imeView, lp);

        Log.i(TAG, "VibeNativeActivity ready, IME view attached");
    }

    /** Called from native via JNI on the main thread. */
    public void showSoftInput() {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (imeView == null) return;
                imeView.setFocusable(true);
                imeView.setFocusableInTouchMode(true);
                imeView.requestFocus();
                InputMethodManager imm = (InputMethodManager)
                    getSystemService(Context.INPUT_METHOD_SERVICE);
                if (imm != null) {
                    imm.showSoftInput(imeView, InputMethodManager.SHOW_IMPLICIT);
                    Log.i(TAG, "showSoftInput");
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
        InputView(Context ctx) { super(ctx); }

        @Override
        public boolean onCheckIsTextEditor() { return true; }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo outAttrs) {
            outAttrs.inputType = EditorInfo.TYPE_CLASS_TEXT
                | EditorInfo.TYPE_TEXT_FLAG_NO_SUGGESTIONS
                | EditorInfo.TYPE_TEXT_FLAG_IME_MULTI_LINE;
            outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI
                | EditorInfo.IME_FLAG_NO_FULLSCREEN
                | EditorInfo.IME_ACTION_DONE;
            return new VibeInputConnection(this, false);
        }
    }

    /**
     * BaseInputConnection that forwards IME events to native.
     *
     * commitText/setComposingText → nativeOnImeCommit (text is delivered as-is;
     * native treats it like typed characters and appends to env.input.text).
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
            if (text != null && text.length() > 0) {
                nativeOnImeCommit(text.toString());
            }
            return true;
        }

        @Override
        public boolean setComposingText(CharSequence text, int newCursorPosition) {
            /* For now, treat composing text as committed. Means autocorrect
             * may double-fire chars. Acceptable for v1; revisit if widgets
             * need a real composing-text concept. */
            if (text != null && text.length() > 0) {
                nativeOnImeCommit(text.toString());
            }
            return true;
        }

        @Override
        public boolean finishComposingText() { return true; }

        @Override
        public boolean deleteSurroundingText(int beforeLength, int afterLength) {
            if (beforeLength > 0) {
                nativeOnImeBackspace(beforeLength);
            }
            return true;
        }

        @Override
        public boolean sendKeyEvent(KeyEvent event) {
            if (event.getAction() == KeyEvent.ACTION_DOWN) {
                int kc = event.getKeyCode();
                if (kc == KeyEvent.KEYCODE_DEL) {
                    nativeOnImeBackspace(1);
                } else {
                    nativeOnImeKey(kc);
                }
            }
            return true;
        }
    }
}
