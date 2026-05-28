package com.vibe.os;

import android.hardware.camera2.CameraCaptureSession;

/** Routes CameraCaptureSession.StateCallback (abstract class) into JS. */
public class JsCameraSessionStateCallback extends CameraCaptureSession.StateCallback {
    private final JsProxyHandler h;
    public JsCameraSessionStateCallback(JsProxyHandler h) { this.h = h; }
    @Override public void onConfigured(CameraCaptureSession s)        { h.dispatch("onConfigured", s); }
    @Override public void onConfigureFailed(CameraCaptureSession s)   { h.dispatch("onConfigureFailed", s); }
    @Override public void onReady(CameraCaptureSession s)             { h.dispatch("onReady", s); }
    @Override public void onActive(CameraCaptureSession s)            { h.dispatch("onActive", s); }
    @Override public void onClosed(CameraCaptureSession s)            { h.dispatch("onClosed", s); }
}
