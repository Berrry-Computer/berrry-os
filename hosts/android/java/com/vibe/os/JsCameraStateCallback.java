package com.vibe.os;

import android.hardware.camera2.CameraDevice;

/** Thin subclass that routes CameraDevice.StateCallback invocations into JS. */
public class JsCameraStateCallback extends CameraDevice.StateCallback {
    private final JsProxyHandler h;
    public JsCameraStateCallback(JsProxyHandler h) { this.h = h; }
    @Override public void onOpened(CameraDevice c)             { h.dispatch("onOpened", c); }
    @Override public void onDisconnected(CameraDevice c)       { h.dispatch("onDisconnected", c); }
    @Override public void onError(CameraDevice c, int error)   { h.dispatch("onError", c, error); }
    @Override public void onClosed(CameraDevice c)             { h.dispatch("onClosed", c); }
}
