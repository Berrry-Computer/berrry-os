package com.vibe.os;

import android.database.ContentObserver;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;

/**
 * Thin ContentObserver subclass that routes change notifications into JS.
 * ContentObserver is abstract, so java.lang.reflect.Proxy can't implement it —
 * hence this shim (registered in g_shims, like the camera/Bluetooth callbacks).
 *
 * Delivers on the main looper so onChange lands on the JS thread's pump cycle.
 * The Uri (when the provider supplies one) is passed through as a String.
 */
public class JsContentObserver extends ContentObserver {
    private final JsProxyHandler h;

    public JsContentObserver(JsProxyHandler h) {
        super(new Handler(Looper.getMainLooper()));
        this.h = h;
    }

    @Override public void onChange(boolean selfChange) {
        h.dispatch("onChange", Boolean.valueOf(selfChange), null);
    }

    @Override public void onChange(boolean selfChange, Uri uri) {
        h.dispatch("onChange", Boolean.valueOf(selfChange),
                   uri == null ? null : uri.toString());
    }
}
