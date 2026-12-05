package com.vibe.os;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorMatrix;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.SurfaceTexture;
import android.graphics.drawable.ColorDrawable;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.params.MeteringRectangle;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.media.MediaScannerConnection;
import android.os.Environment;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.util.Log;
import android.util.Range;
import android.util.Rational;
import android.util.Size;
import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.widget.PopupWindow;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.text.SimpleDateFormat;
import java.util.Arrays;
import java.util.Date;
import java.util.Locale;

/**
 * env.camera on an LCD Android host (hosts/android/jni/camera_android.c):
 * the same contract as iOS's BerrryCameraController. Camera2 streams a color
 * preview into a TextureView in a PopupWindow over the native surface, at
 * the rect the widget gives setRect (canvas pixels = window pixels); the
 * widget draws its controls around it and never sees a frame. Stills are
 * JPEGs in DCIM/Camera.
 *
 * Threads: the static methods are called from the JS thread and only post.
 * Camera2 state lives on "berrry.camera"; views on the UI thread. Status is
 * a set of volatile fields; every change calls nativeChanged() so the JS
 * thread repaints the widget, which reads status().
 *
 * E-ink hosts do not install env.camera (lib/_camera.js keeps the luma path
 * there): a live preview on e-ink is a smear.
 */
public final class CameraOverlay {
    private static final String TAG = "VibeCamera";
    private static final int PREVIEW_MAX_W = 1920, PREVIEW_MAX_H = 1440;

    private static Activity activity;
    private static Handler ui, cam;
    private static PopupWindow popup;
    private static TextureView view;

    private static volatile String state = "idle", error = "", path = "";
    private static volatile boolean front, flash, hasFlash, capturing;
    private static volatile int rx, ry, rw, rh;

    // berrry.camera thread only.
    private static boolean started;
    private static int gen;            // bumped by every open/close: stale callbacks drop out
    private static int permWaitMs;
    private static CameraDevice device;
    private static CameraCaptureSession session;
    private static ImageReader jpeg;
    private static Surface previewSurface;
    private static SurfaceTexture texture;   // the view's, while it is on screen
    private static volatile boolean awaitingFrame;   // a session started; no frame shown yet
    private static CameraCharacteristics chars;
    private static Size previewSize;
    private static int sensorOrientation;
    private static float exposure;
    private static MeteringRectangle[] focusRegions;
    private static boolean monoEffect, pendingMono;

    static native void nativeChanged();

    private static void changed() {
        try { nativeChanged(); } catch (UnsatisfiedLinkError e) { /* .so without it */ }
    }

    private static void publish(String s, String err) {
        state = s;
        error = err == null ? "" : err;
        // Not live: take the preview off the screen, or its last frame sits
        // over the widget's error text.
        if (!live(s) && ui != null) ui.post(CameraOverlay::hideOnUi);
        changed();
    }

    private static boolean live(String s) {
        return "starting".equals(s) || "ready".equals(s);
    }

    public static void init(Activity a) {
        if (activity != null) return;
        activity = a;
        ui = new Handler(Looper.getMainLooper());
        HandlerThread t = new HandlerThread("berrry.camera");
        t.start();
        cam = new Handler(t.getLooper());
    }

    // ---- env.camera ---------------------------------------------------------

    public static void start() {
        if (cam == null) return;
        cam.post(() -> {
            if (started) return;
            started = true;
            permWaitMs = 0;
            open();
        });
    }

    public static void stop() {
        if (cam == null) return;
        cam.post(() -> {
            started = false;
            close();
            publish("idle", null);
        });
        ui.post(CameraOverlay::hideOnUi);
    }

    /** The activity paused: release the sensor. The widget sees "idle" when
     *  it renders after resume and starts it again. */
    public static void onActivityPause() {
        if (cam == null) return;
        stop();
    }

    public static String status() {
        StringBuilder b = new StringBuilder(160);
        b.append("{\"state\":").append(quote(state))
         .append(",\"error\":").append(quote(error))
         .append(",\"path\":").append(quote(path))
         .append(",\"front\":").append(front)
         .append(",\"flash\":").append(flash)
         .append(",\"hasFlash\":").append(hasFlash)
         .append(",\"capturing\":").append(capturing)
         .append(",\"behind\":true")
         .append(",\"qr\":\"\"}");
        return b.toString();
    }

    public static void setRect(int x, int y, int w, int h) {
        if (ui == null) return;
        if (x == rx && y == ry && w == rw && h == rh && popup != null) return;
        rx = x; ry = y; rw = Math.max(1, w); rh = Math.max(1, h);
        ui.post(CameraOverlay::layoutOnUi);
    }

    public static void flip() {
        if (cam == null) return;
        cam.post(() -> {
            front = !front;
            focusRegions = null;
            if (!started) { changed(); return; }
            close();
            open();
        });
    }

    public static void setFlash(boolean on) {
        flash = on;
        changed();
    }

    public static void setExposure(float ev) {
        if (cam == null) return;
        cam.post(() -> {
            exposure = ev;
            repeatPreview();
        });
    }

    /** x, y: canvas pixels, like the widget's hit zone. */
    public static void focus(int x, int y) {
        if (cam == null) return;
        final float nx = (x - rx) / (float) Math.max(1, rw), ny = (y - ry) / (float) Math.max(1, rh);
        cam.post(() -> focusAt(nx, ny));
    }

    public static void capture(boolean mono) {
        if (cam == null) return;
        cam.post(() -> {
            if (!"ready".equals(state) || capturing || session == null) return;
            capturing = true;
            pendingMono = mono;
            changed();
            if (flash && hasFlash) precaptureThenShoot(gen);
            else shoot();
        });
    }

    public static String directory() {
        return new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM), "Camera")
            .getAbsolutePath();
    }

    // ---- open / close (berrry.camera) ----------------------------------------

    private static void open() {
        final int g = ++gen;
        if (activity.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            if (permWaitMs == 0) {
                publish("permission", null);
                ui.post(() -> activity.requestPermissions(new String[]{Manifest.permission.CAMERA}, 7101));
            }
            // The answer goes to onRequestPermissionsResult, which this class
            // does not see: poll, as lib/_camera.js does.
            if (permWaitMs >= 60000) { publish("error", "Camera permission denied"); return; }
            permWaitMs += 500;
            cam.postDelayed(() -> { if (started && g == gen) open(); }, 500);
            return;
        }
        CameraManager cm = (CameraManager) activity.getSystemService(Activity.CAMERA_SERVICE);
        try {
            String id = pickCamera(cm, front);
            if (id == null && front) { front = false; id = pickCamera(cm, false); }
            if (id == null) { publish("error", "Camera unavailable"); return; }
            chars = cm.getCameraCharacteristics(id);
            Integer so = chars.get(CameraCharacteristics.SENSOR_ORIENTATION);
            sensorOrientation = so == null ? 90 : so;
            Boolean fl = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
            hasFlash = fl != null && fl;
            int[] effects = chars.get(CameraCharacteristics.CONTROL_AVAILABLE_EFFECTS);
            monoEffect = false;
            if (effects != null) for (int e : effects) if (e == CameraMetadata.CONTROL_EFFECT_MODE_MONO) monoEffect = true;
            StreamConfigurationMap map = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            // 4:3 like the stock camera, else 16:9: the largest JPEG by area
            // can be a square mode (the A142's front lens: 2448x2448).
            Size[] jpegs = map.getOutputSizes(ImageFormat.JPEG);
            Size still = largest(jpegs, new Size(4, 3), Integer.MAX_VALUE, Integer.MAX_VALUE);
            if (still == null) still = largest(jpegs, new Size(16, 9), Integer.MAX_VALUE, Integer.MAX_VALUE);
            if (still == null) still = largest(jpegs, null, Integer.MAX_VALUE, Integer.MAX_VALUE);
            previewSize = largest(map.getOutputSizes(SurfaceTexture.class), still, PREVIEW_MAX_W, PREVIEW_MAX_H);
            if (previewSize == null) previewSize = largest(map.getOutputSizes(SurfaceTexture.class), null, PREVIEW_MAX_W, PREVIEW_MAX_H);
            if (texture != null) {
                texture.setDefaultBufferSize(previewSize.getWidth(), previewSize.getHeight());
                previewSurface = new Surface(texture);
            }
            jpeg = ImageReader.newInstance(still.getWidth(), still.getHeight(), ImageFormat.JPEG, 2);
            jpeg.setOnImageAvailableListener(r -> onJpeg(r, g), cam);
            publish("starting", null);
            ui.post(CameraOverlay::layoutOnUi);
            cm.openCamera(id, new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice d) {
                    if (g != gen) { d.close(); return; }
                    device = d;
                    ui.post(() -> {
                        if (activity instanceof VibeNativeActivity) ((VibeNativeActivity) activity).setOrientationTracking(true);
                    });
                    trySession(g);
                }
                @Override public void onDisconnected(CameraDevice d) {
                    d.close();
                    if (g == gen) { device = null; publish("interrupted", "Camera in use by another app"); }
                }
                @Override public void onError(CameraDevice d, int code) {
                    d.close();
                    if (g == gen) { device = null; publish("error", "Camera error " + code); }
                }
            }, cam);
        } catch (CameraAccessException | RuntimeException e) {
            Log.w(TAG, "open failed", e);
            publish("error", "Camera unavailable");
        }
    }

    private static void close() {
        gen++;
        if (session != null) { try { session.close(); } catch (RuntimeException ignored) {} session = null; }
        if (device != null) { device.close(); device = null; }
        if (jpeg != null) { jpeg.close(); jpeg = null; }
        if (previewSurface != null) { previewSurface.release(); previewSurface = null; }
        awaitingFrame = false;
        capturing = false;
        // The last frame of this lens must not show while the next opens.
        ui.post(() -> { if (view != null) view.setAlpha(0f); });
        ui.post(() -> {
            if (activity instanceof VibeNativeActivity) ((VibeNativeActivity) activity).setOrientationTracking(false);
        });
    }

    private static String pickCamera(CameraManager cm, boolean wantFront) throws CameraAccessException {
        int want = wantFront ? CameraCharacteristics.LENS_FACING_FRONT : CameraCharacteristics.LENS_FACING_BACK;
        for (String id : cm.getCameraIdList()) {
            Integer f = cm.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING);
            if (f != null && f == want) return id;
        }
        return null;
    }

    /** Largest size within max, with `aspect`'s aspect ratio when given. */
    private static Size largest(Size[] sizes, Size aspect, int maxW, int maxH) {
        Size best = null;
        if (sizes == null) return null;
        for (Size s : sizes) {
            if (s.getWidth() > maxW || s.getHeight() > maxH) continue;
            // Within 2%: sensor sizes are rarely an exact ratio (4080x3072).
            if (aspect != null && Math.abs(s.getWidth() * (float) aspect.getHeight() / (s.getHeight() * (float) aspect.getWidth()) - 1) > 0.02f) continue;
            if (best == null || (long) s.getWidth() * s.getHeight() > (long) best.getWidth() * best.getHeight()) best = s;
        }
        return best;
    }

    // The session needs the device and the TextureView's surface; whichever
    // comes second starts it.
    private static void trySession(final int g) {
        if (g != gen || device == null || session != null || previewSurface == null || jpeg == null) return;
        try {
            device.createCaptureSession(Arrays.asList(previewSurface, jpeg.getSurface()),
                new CameraCaptureSession.StateCallback() {
                    @Override public void onConfigured(CameraCaptureSession s) {
                        if (g != gen) { s.close(); return; }
                        session = s;
                        awaitingFrame = true;
                        repeatPreview();
                    }
                    @Override public void onConfigureFailed(CameraCaptureSession s) {
                        if (g == gen) publish("error", "Camera could not start");
                    }
                }, cam);
        } catch (CameraAccessException | RuntimeException e) {
            Log.w(TAG, "session failed", e);
            publish("error", "Camera could not start");
        }
    }

    private static CaptureRequest.Builder previewRequest() throws CameraAccessException {
        CaptureRequest.Builder b = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
        b.addTarget(previewSurface);
        applyCommon(b);
        if (focusRegions != null) {
            b.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_AUTO);
            b.set(CaptureRequest.CONTROL_AF_REGIONS, focusRegions);
            b.set(CaptureRequest.CONTROL_AE_REGIONS, focusRegions);
        } else {
            b.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
        }
        return b;
    }

    private static void applyCommon(CaptureRequest.Builder b) {
        b.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO);
        b.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON);
        Range<Integer> r = chars.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE);
        Rational step = chars.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP);
        if (r != null && step != null && step.floatValue() > 0) {
            int n = Math.round(exposure / step.floatValue());
            b.set(CaptureRequest.CONTROL_AE_EXPOSURE_COMPENSATION, Math.max(r.getLower(), Math.min(r.getUpper(), n)));
        }
    }

    private static void repeatPreview() {
        if (session == null || device == null) return;
        try {
            session.setRepeatingRequest(previewRequest().build(), null, cam);
        } catch (CameraAccessException | RuntimeException e) {
            Log.w(TAG, "preview failed", e);
            publish("error", "Camera could not start");
        }
    }

    // ---- focus ---------------------------------------------------------------

    /** nx, ny: 0..1 across the preview rect, as displayed (center-cropped,
     *  mirrored for the front lens), mapped back onto the sensor. */
    private static void focusAt(float nx, float ny) {
        if (session == null || chars == null || nx < 0 || nx > 1 || ny < 0 || ny > 1) return;
        Integer maxAf = chars.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AF);
        Rect active = chars.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
        if (maxAf == null || maxAf < 1 || active == null) return;
        float[] crop = cropScale();
        float u = 0.5f + (nx - 0.5f) / crop[0], v = 0.5f + (ny - 0.5f) / crop[1];
        if (front) u = 1 - u;
        float sx, sy;
        switch (sensorOrientation) {
            case 90:  sx = v;     sy = 1 - u; break;
            case 180: sx = 1 - u; sy = 1 - v; break;
            case 270: sx = 1 - v; sy = u;     break;
            default:  sx = u;     sy = v;
        }
        int half = Math.max(1, Math.min(active.width(), active.height()) / 10);
        int cx = active.left + Math.round(sx * active.width()), cy = active.top + Math.round(sy * active.height());
        int l = Math.max(active.left, cx - half), t = Math.max(active.top, cy - half);
        int r = Math.min(active.right - 1, cx + half), b = Math.min(active.bottom - 1, cy + half);
        focusRegions = new MeteringRectangle[]{
            new MeteringRectangle(l, t, Math.max(1, r - l), Math.max(1, b - t), MeteringRectangle.METERING_WEIGHT_MAX)};
        try {
            session.stopRepeating();
            CaptureRequest.Builder trigger = previewRequest();
            trigger.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_START);
            session.capture(trigger.build(), null, cam);
            repeatPreview();
        } catch (CameraAccessException | RuntimeException e) {
            Log.w(TAG, "focus failed", e);
        }
    }

    // ---- capture -------------------------------------------------------------

    private static void precaptureThenShoot(final int g) {
        try {
            CaptureRequest.Builder b = previewRequest();
            b.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON_ALWAYS_FLASH);
            session.setRepeatingRequest(b.build(), null, cam);
            b.set(CaptureRequest.CONTROL_AE_PRECAPTURE_TRIGGER, CaptureRequest.CONTROL_AE_PRECAPTURE_TRIGGER_START);
            session.capture(b.build(), null, cam);
        } catch (CameraAccessException | RuntimeException e) {
            Log.w(TAG, "precapture failed", e);
        }
        // Metering with the flash takes a few frames; then the still.
        cam.postDelayed(() -> { if (g == gen) shoot(); }, 700);
    }

    private static void shoot() {
        try {
            CaptureRequest.Builder b = device.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE);
            b.addTarget(jpeg.getSurface());
            applyCommon(b);
            b.set(CaptureRequest.CONTROL_AF_MODE, focusRegions != null
                ? CaptureRequest.CONTROL_AF_MODE_AUTO : CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            if (focusRegions != null) b.set(CaptureRequest.CONTROL_AF_REGIONS, focusRegions);
            if (flash && hasFlash) b.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON_ALWAYS_FLASH);
            if (pendingMono && monoEffect) b.set(CaptureRequest.CONTROL_EFFECT_MODE, CaptureRequest.CONTROL_EFFECT_MODE_MONO);
            b.set(CaptureRequest.JPEG_ORIENTATION, jpegOrientation());
            b.set(CaptureRequest.JPEG_QUALITY, (byte) 92);
            session.capture(b.build(), null, cam);
        } catch (CameraAccessException | RuntimeException e) {
            Log.w(TAG, "capture failed", e);
            capturing = false;
            publish(state, "Photo capture failed");
        }
        if (flash && hasFlash) repeatPreview();
    }

    private static int jpegOrientation() {
        int d = 0;
        if (activity instanceof VibeNativeActivity) d = ((VibeNativeActivity) activity).getDeviceOrientationDegrees();
        return front ? (sensorOrientation - d + 360) % 360 : (sensorOrientation + d) % 360;
    }

    private static void onJpeg(ImageReader r, int g) {
        Image img = null;
        try {
            img = r.acquireLatestImage();
            if (img == null) return;
            ByteBuffer buf = img.getPlanes()[0].getBuffer();
            byte[] data = new byte[buf.remaining()];
            buf.get(data);
            img.close();
            img = null;
            int orient = jpegOrientation();
            if (pendingMono && !monoEffect) data = monochrome(data, orient);
            File dir = new File(directory());
            if (!dir.isDirectory() && !dir.mkdirs()) throw new java.io.IOException("cannot create " + dir);
            String name = "IMG_" + new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(new Date());
            File f = new File(dir, name + ".jpg");
            for (int i = 1; f.exists(); i++) f = new File(dir, name + "_" + i + ".jpg");
            try (FileOutputStream out = new FileOutputStream(f)) { out.write(data); }
            MediaScannerConnection.scanFile(activity, new String[]{f.getAbsolutePath()}, new String[]{"image/jpeg"}, null);
            path = f.getAbsolutePath();
            capturing = false;
            publish(state, null);
        } catch (Exception e) {
            Log.w(TAG, "save failed", e);
            capturing = false;
            publish(state, "Photo could not be saved");
        } finally {
            if (img != null) img.close();
        }
    }

    /** A lens without the MONO effect: gray it here. Decoding drops the EXIF
     *  orientation, so the pixels are turned upright too. */
    private static byte[] monochrome(byte[] data, int orient) {
        Bitmap src = BitmapFactory.decodeByteArray(data, 0, data.length);
        if (src == null) return data;
        Matrix m = new Matrix();
        m.postRotate(orient);
        Bitmap rot = Bitmap.createBitmap(src, 0, 0, src.getWidth(), src.getHeight(), m, true);
        Bitmap out = Bitmap.createBitmap(rot.getWidth(), rot.getHeight(), Bitmap.Config.ARGB_8888);
        ColorMatrix cm = new ColorMatrix();
        cm.setSaturation(0);
        Paint p = new Paint();
        p.setColorFilter(new ColorMatrixColorFilter(cm));
        new Canvas(out).drawBitmap(rot, 0, 0, p);
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        out.compress(Bitmap.CompressFormat.JPEG, 92, bytes);
        return bytes.toByteArray();
    }

    // ---- view (UI thread) ----------------------------------------------------

    /** Content scale over a stretched fill, per axis: the preview is
     *  center-cropped to the rect. Portrait app, so the buffer is turned. */
    private static float[] cropScale() {
        Size s = previewSize;
        float vw = Math.max(1, rw), vh = Math.max(1, rh);
        if (s == null) return new float[]{1, 1};
        float ca = s.getHeight() / (float) s.getWidth();   // content w/h once upright
        float va = vw / vh;
        return va > ca ? new float[]{1, va / ca} : new float[]{ca / va, 1};
    }

    private static void layoutOnUi() {
        if (activity == null) return;
        boolean want = live(state) && rw > 1 && rh > 1;
        if (!want) { hideOnUi(); return; }
        if (view == null) {
            view = new TextureView(activity);
            view.setOpaque(false);
            view.setAlpha(0f);
            view.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
                @Override public void onSurfaceTextureAvailable(SurfaceTexture st, int w, int h) { attachSurface(st); }
                @Override public void onSurfaceTextureSizeChanged(SurfaceTexture st, int w, int h) { applyTransform(); }
                @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture st) {
                    cam.post(() -> {
                        if (session != null) { try { session.close(); } catch (RuntimeException ignored) {} session = null; }
                        if (previewSurface != null) { previewSurface.release(); previewSurface = null; }
                        if (texture == st) texture = null;
                    });
                    return true;
                }
                @Override public void onSurfaceTextureUpdated(SurfaceTexture st) {
                    if (!awaitingFrame || view == null) return;
                    awaitingFrame = false;
                    view.setAlpha(1f);
                    cam.post(() -> { if (session != null && !"ready".equals(state)) publish("ready", null); });
                }
            });
        }
        if (popup == null) {
            popup = new PopupWindow(view, rw, rh, false);
            popup.setTouchable(false);
            popup.setFocusable(false);
            popup.setClippingEnabled(false);
            popup.setAnimationStyle(0);
            // Under the activity window, not over it: the widget clears the
            // canvas where the preview shows (ctx.clearRect) and draws its
            // controls on top. status().behind tells it so.
            popup.setWindowLayoutType(android.view.WindowManager.LayoutParams.TYPE_APPLICATION_MEDIA);
            popup.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        }
        if (popup.isShowing()) popup.update(rx, ry, rw, rh);
        else popup.showAtLocation(activity.getWindow().getDecorView(), Gravity.TOP | Gravity.LEFT, rx, ry);
        applyTransform();
        SurfaceTexture st0 = view.getSurfaceTexture();
        if (st0 != null && view.isAvailable()) attachSurface(st0);
    }

    private static void attachSurface(final SurfaceTexture st) {
        applyTransform();
        cam.post(() -> {
            if (texture == st) return;
            texture = st;
            if (previewSurface != null) { previewSurface.release(); previewSurface = null; }
            if (!started || previewSize == null) return;   // open() makes the surface
            st.setDefaultBufferSize(previewSize.getWidth(), previewSize.getHeight());
            previewSurface = new Surface(st);
            trySession(gen);
        });
    }

    private static void applyTransform() {
        if (view == null) return;
        float[] c = cropScale();
        Matrix m = new Matrix();
        m.setScale(c[0], c[1], rw / 2f, rh / 2f);
        view.setTransform(m);
    }

    private static void hideOnUi() {
        if (popup != null && popup.isShowing()) popup.dismiss();
        if (view != null) view.setAlpha(0f);
        // A new popup and view next time: the old SurfaceTexture went with
        // the window.
        popup = null;
        view = null;
    }

    private static String quote(String s) {
        StringBuilder b = new StringBuilder(s.length() + 2).append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c < 0x20) b.append(String.format(Locale.US, "\\u%04x", (int) c));
            else b.append(c);
        }
        return b.append('"').toString();
    }
}
