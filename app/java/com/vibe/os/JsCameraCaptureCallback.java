package com.vibe.os;

import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CaptureFailure;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.CaptureResult;
import android.hardware.camera2.TotalCaptureResult;

/**
 * Routes CameraCaptureSession.CaptureCallback (abstract class with empty
 * defaults) into JS. Override the common hooks; the rest stay no-op so we
 * don't flood the proxy queue per-frame with onCaptureProgressed unless
 * needed.
 */
public class JsCameraCaptureCallback extends CameraCaptureSession.CaptureCallback {
    private final JsProxyHandler h;
    public JsCameraCaptureCallback(JsProxyHandler h) { this.h = h; }

    @Override
    public void onCaptureCompleted(CameraCaptureSession s, CaptureRequest req, TotalCaptureResult result) {
        h.dispatch("onCaptureCompleted", s, req, result);
    }

    @Override
    public void onCaptureFailed(CameraCaptureSession s, CaptureRequest req, CaptureFailure failure) {
        h.dispatch("onCaptureFailed", s, req, failure);
    }

    @Override
    public void onCaptureStarted(CameraCaptureSession s, CaptureRequest req, long timestamp, long frameNumber) {
        h.dispatch("onCaptureStarted", s, req, Long.valueOf(timestamp), Long.valueOf(frameNumber));
    }
}
